"""Run in an isolated Frappe test transaction. No account or client secrets required."""

import io
import secrets
import unittest
import uuid
from datetime import timedelta

import frappe
from PIL import Image
from werkzeug.test import EnvironBuilder
from werkzeug.wrappers import Request

from fengjing_app.fengjing_business import device_service as svc


class TestDeviceService(unittest.TestCase):
	def setUp(self):
		self.addCleanup(frappe.db.rollback)
		self.addCleanup(setattr, frappe.local, "request", getattr(frappe.local, "request", None))
		self.viewer = secrets.token_urlsafe(32)
		self.key = secrets.token_urlsafe(32)
		self.user = frappe.session.user
		self.name = str(uuid.uuid4())
		self.call(
			"register", name="测试设备", version="1.3.0", confirmed=True, supported=list(svc.FEATURES)
		)

	def call(self, action, *, image=None, user=None, viewer=None, key=None, **data):
		device = action in svc.DEVICE_CALLS
		if action == "register":
			data["account"] = self.user
		headers = (
			{"X-FJ-Device-Key": key or self.key} if device else {"X-FJ-Viewer-Key": viewer or self.viewer}
		)
		files = {"image": (io.BytesIO(image), "test.png", "image/png")} if image else {}
		frappe.local.request = Request(
			EnvironBuilder(method="POST", headers=headers, data=files).get_environ()
		)
		return svc._dispatch(user or self.user, action, data, device, self.name)

	def bind(self):
		self.assertTrue(self.call("bind", confirmed=True)["approved"])
		self.assertTrue(self.call("heartbeat")["approved"])
		self.call("confirm_binding", confirmed=True)
		self.assertTrue(self.call("heartbeat")["online"])

	def test_presence_only(self):
		self.key = secrets.token_urlsafe(32)
		self.name = str(uuid.uuid4())
		params = dict(account=self.user, supported=list(svc.FEATURES), version="1.5.0")
		with self.assertRaisesRegex(svc.Problem, "DENIED"):
			self.call("sign_in_device", user="Guest", **params)
		with self.assertRaisesRegex(svc.Problem, "INVALID_INPUT"):
			self.call("sign_in_device", text="not allowed", **params)
		self.assertEqual(self.call("sign_in_device", **params)["binding"], "Bound")
		self.assertTrue(self.call("heartbeat")["online"])
		detail = self.call("detail")
		self.assertFalse(detail["hardware"])
		self.assertFalse(any(f.get("id") for f in detail["features"].values()))
		self.call("revoke")
		with self.assertRaisesRegex(svc.Problem, "DEVICE_AUTH"):
			self.call("heartbeat")
		with self.assertRaisesRegex(svc.Problem, "UUID_IN_USE"):
			self.call("sign_in_device", **params)

	def test_auth(self):
		self.assertEqual(self.call("heartbeat")["binding"], "Pending")
		with self.assertRaisesRegex(svc.Problem, "CONSENT_REQUIRED"):
			self.call("bind")
		with self.assertRaisesRegex(svc.Problem, "STATE"):
			self.call("confirm_binding", confirmed=True)
		with self.assertRaisesRegex(svc.Problem, "DEVICE_AUTH"):
			self.call("confirm_binding", confirmed=True, key=secrets.token_urlsafe(32))
		self.bind()
		with self.assertRaisesRegex(svc.Problem, "DEVICE_AUTH"):
			self.call("heartbeat", key=secrets.token_urlsafe(32))
		with self.assertRaisesRegex(svc.Problem, "NOT_FOUND"):
			self.call("detail", user="Guest")
		self.call("disable")
		with self.assertRaisesRegex(svc.Problem, "DISABLED"):
			self.call("heartbeat")
		self.call("enable")
		self.assertFalse(self.call("detail")["online"])
		self.call("revoke")
		with self.assertRaisesRegex(svc.Problem, "DEVICE_AUTH"):
			self.call("heartbeat")
		self.call("unbind")
		self.assertNotIn(self.name, [d["uuid"] for d in self.call("list")["devices"]])

	def test_consent(self):
		self.bind()
		for f in ("text",):
			args = dict(feature=f, **self.call("request", feature=f))
			with self.assertRaisesRegex(svc.Problem, "CONSENT_REQUIRED"):
				self.call("share", **args, kind="text", text="test")
			self.call("share", **args, kind="text", text="private draft", confirmed=True)
			with self.assertRaisesRegex(svc.Problem, "VIEWER_ONLY"):
				self.call("read", **args, viewer=secrets.token_urlsafe(32))
			self.assertEqual(self.call("read", **args)["text"], "private draft")
			self.call("stop", **args)
			with self.assertRaisesRegex(svc.Problem, "STALE_SESSION"):
				self.call("read", **args)
		self.assertNotIn("private draft", str(self.call("audit")["events"]))
		args = dict(feature="hardware", **self.call("request", feature="hardware"))
		hw = {"memory": [{"slot": 1}, {"slot": 2}]}
		self.call("share", **args, hardware=hw, confirmed=True)
		self.assertEqual(self.call("detail")["hardware"], hw)
		self.call("withdraw", feature="hardware")
		self.assertFalse(self.call("detail")["hardware"])

	def test_hardware_size(self):
		self.bind()
		args = dict(feature="hardware", **self.call("request", feature="hardware"))
		rows = [{"型号":"A"*400} for _ in range(500)]
		with self.assertRaisesRegex(svc.Problem, "TOO_LARGE"):
			self.call("share", **args, hardware={"identifiers": rows*2}, confirmed=True)
		self.call("share", **args, hardware={"identifiers": rows}, confirmed=True)
		self.assertEqual(self.call("detail")["hardware"]["identifiers"], rows)
		self.assertEqual(svc.MAX_TEXT, 32768)

	def test_frappe_exchange(self):
		from frappe.app import make_form_dict
		from unittest.mock import patch
		self.bind()
		headers = {"X-FJ-Device-Key": self.key, "X-FJ-Client": "desktop"}
		frappe.local.response_headers = {}
		frappe.local.request = Request(EnvironBuilder(method="GET", headers=headers).get_environ())
		with patch("frappe.sessions.get_csrf_token",return_value="fixture"):
			self.assertEqual(svc.device_context()["protocol"], 2)
		args = dict(feature="hardware", **self.call("request", feature="hardware"))
		data = {"identifiers":[{"型号":"设备"*63} for i in range(640)]}
		packet = dict(action="share",uuid=self.name,confirmed=True,hardware=data,**args)
		raw = svc._json({"packet":packet}).encode()
		self.assertGreater(len(raw), 230*1024)
		req = Request(EnvironBuilder(method="POST",headers=headers,content_type="application/json",data=raw).get_environ())
		frappe.local.request = req
		make_form_dict(req)
		reply = svc.exchange(**frappe.form_dict)
		self.assertTrue(reply.get("ok"), reply.get("code"))
		self.assertEqual(self.call("detail")["hardware"], data)

	def test_picture(self):
		self.bind()
		buf = io.BytesIO()
		Image.new("RGB", (5, 7)).save(buf, "PNG")
		for feature in ("screenshot",):
			args = dict(feature=feature, **self.call("request", feature=feature))
			with self.assertRaisesRegex(svc.Problem, "BAD_IMAGE"):
				self.call("share", **args, confirmed=True, kind="image", image=b"not an image")
			self.call("share", **args, confirmed=True, kind="image", image=buf.getvalue())
			file = frappe.get_doc("File", {"attached_to_doctype": svc.DEVICE, "attached_to_name": self.name})
			self.assertTrue(file.is_private)
			self.assertNotEqual(file.get_content(), buf.getvalue())
			self.assertEqual(svc.base64.b64decode(self.call("read", **args)["png"]), buf.getvalue())
			self.call("withdraw", **args)
			self.assertFalse(frappe.db.exists("File", file.name))

	def test_screen_audio_negotiation(self):
		head = "v=0\r\na=fingerprint:x\r\na=candidate:x\r\na=ice-ufrag:x\r\na=ice-pwd:x\r\n"
		video = "m=video 9 RTP/AVP 96\r\na=sendonly\r\n"
		audio = "m=audio 9 RTP/AVP 111\r\na=sendonly\r\n"
		offer = head + video + audio
		self.assertEqual(svc._sdp(offer, "screen", system_audio=True), offer)
		answer = offer.replace("sendonly", "recvonly")
		self.assertEqual(svc._sdp(answer, "screen", answer=True, system_audio=True), answer)
		with self.assertRaisesRegex(svc.Problem, "BAD_SDP"):
			svc._sdp(offer, "screen")
		for invalid in [offer + audio, head + audio, head + video + audio.replace("sendonly", "sendrecv")]:
			with self.assertRaisesRegex(svc.Problem, "BAD_SDP"):
				svc._sdp(invalid, "screen", system_audio=True)

	def test_expiry_and_reject(self):
		self.bind()
		args = dict(feature="screen", **self.call("request", feature="screen"))
		self.call("decline", **args)
		with self.assertRaisesRegex(svc.Problem, "STALE_SESSION"):
			self.call("share", **args, confirmed=True)
		self.call("request", feature="file")
		doc = frappe.get_doc(svc.DEVICE, self.name)
		svc._expire(doc, svc._dict(doc.sessions_json), svc.now_datetime() + timedelta(seconds=125))
		self.assertEqual(self.call("detail")["features"]["file"]["state"], "idle")
		with self.assertRaisesRegex(svc.Problem, "TOO_LARGE"):
			svc._file_meta({"filename": "a", "bytes": svc.MAX_FILE + 1})

	def test_same_account_devices(self):
		self.bind()
		first_id, first_key = self.name, self.key
		session = self.call("request", feature="text")
		self.name = str(uuid.uuid4())
		with self.assertRaisesRegex(svc.Problem, "KEY_IN_USE"):
			self.call("register", name="第二台", version="1.3.0", confirmed=True, supported=["text"])
		self.key = secrets.token_urlsafe(32)
		self.call("register", name="第二台", version="1.3.0", confirmed=True, supported=["text"])
		self.bind()
		self.assertEqual(self.call("heartbeat")["features"]["text"]["state"], "idle")
		with self.assertRaisesRegex(svc.Problem, "DEVICE_AUTH"):
			self.call("heartbeat", key=first_key)
		with self.assertRaisesRegex(svc.Problem, "STALE_SESSION"):
			self.call("share", **session, feature="text", confirmed=True, kind="text", text="wrong device")
		self.call("release")
		self.name, self.key = first_id, first_key
		self.assertEqual(self.call("heartbeat")["features"]["text"]["id"], session["session_id"])

	def test_pair_timeout(self):
		doc = frappe.get_doc(svc.DEVICE, self.name)
		self.assertFalse(svc._expire(doc, {}, svc.now_datetime() + timedelta(seconds=305)))
		self.assertFalse(frappe.db.exists(svc.DEVICE, self.name))
