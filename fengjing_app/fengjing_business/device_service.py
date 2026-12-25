"""Owner-only device registry and consent broker. No desktop capture or remote execution."""

import base64
import hashlib
import hmac
import io
import json
import re
import uuid
from datetime import timedelta

import frappe
from cryptography.fernet import Fernet, InvalidToken
from frappe.utils import get_datetime, now_datetime
from PIL import Image, ImageOps, UnidentifiedImageError

DEVICE = "Fengjing Device"
LOG = "Fengjing Device Log"
FEATURES = ("screenshot", "text", "screen", "hardware", "file")
RTC = ("screen", "file")
SECTIONS = ("system", "cpu", "board", "memory", "gpu", "disks", "displays", "network", "identifiers")
DEVICE_CALLS = {
	"register",
	"sign_in_device",
	"confirm_binding",
	"heartbeat",
	"share",
	"decline",
	"failure",
	"receive_answer",
	"withdraw",
	"release",
}
DESK_CALLS = {
	"list",
	"detail",
	"audit",
	"bind",
	"rename",
	"enable",
	"disable",
	"revoke",
	"unbind",
	"request",
	"stop",
	"read",
	"answer",
	"clear_hardware",
}
MAX_IMAGE = 4 * 1024 * 1024
MAX_FILE = 128 * 1024 * 1024
MAX_TEXT = 32768
MAX_PACKET = 98304
MAX_HARDWARE = 256 * 1024
HARDWARE_PACKET = MAX_HARDWARE + 8192
ONLINE = 90
LIFETIME = 900
LEASE = 45
ISSUES = {
	"unavailable",
	"permission_denied",
	"cancelled",
	"connection_failed",
	"transfer_failed",
	"capture_failed",
}


class Problem(Exception):
	"""Only fixed codes cross the API boundary."""


def require(condition, code="INVALID_INPUT"):
	if not condition:
		raise Problem(code)


def _json(obj):
	return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _dict(val):
	return json.loads(val) if isinstance(val, str) and val else (val or {})


def _string(val, limit, empty=False):
	require(isinstance(val, str) and len(val) <= limit and (empty or val.strip()))
	require(not re.search(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", val))
	return val.strip()


def _digest(value):
	return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _key(header):
	key = frappe.get_request_header(header) or ""
	require(re.fullmatch(r"[A-Za-z0-9_-]{43}", key), "KEY_REQUIRED")
	return _digest(key)


def _viewer():
	return _key("X-FJ-Viewer-Key")


def _clock(t):
	return int(t.timestamp())


def _stamp(t):
	return str(t)[:19] if t else None


def _rate(key, count, seconds):
	cache = frappe.cache
	name = cache.make_key("fj-dev:rate:" + _digest(key))
	hits = cache.incr(name)
	if hits == 1:
		cache.expire(name, seconds)
	require(hits <= count, "RATE_LIMIT")


def _audit(user, name, action, feature="", sid="", *, device=False, auth="", reason=""):
	entry = frappe.get_doc(
		dict(
			doctype=LOG,
			account=user,
			occurred_at=now_datetime(),
			operation=action,
			source_device=name if device else ("Scheduler" if action == "expired" else "Desk"),
			target_device="Desk" if device else name,
			authorization=auth or ("denied" if reason else ""),
			outcome="failed" if reason else "ok",
			reason=reason,
			feature=feature,
			session_id=sid,
			owner=user,
		)
	)
	entry.flags.fj_device_service = True
	entry.insert(ignore_permissions=True)


def _cache_key(name, sid):
	return f"fj-dev:{name}:{sid}"


def _cached(key):
	return frappe.cache.get_value(key, expires=True, use_local_cache=False)


def _retire(key):
	frappe.db.after_commit.add(lambda: frappe.cache.delete_value(key))


def _put(key, value, ttl):
	frappe.cache.set_value(key, value, expires_in_sec=ttl)
	frappe.db.after_rollback.add(lambda: frappe.cache.delete_value(key))


def _displays(items):
	"""Only transient references and display dimensions, never device names or hardware IDs."""
	require(isinstance(items, list) and len(items) <= 16)
	keys = set()
	for number, row in enumerate(items, 1):
		require(isinstance(row, dict) and set(row) == {"key", "number", "primary", "width", "height"})
		key = row["key"]
		require(isinstance(key, str) and re.fullmatch(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", key))
		require(key not in keys and type(row["number"]) is int and row["number"] == number)
		require(type(row["primary"]) is bool)
		require(all(type(row[k]) is int and 0 < row[k] <= 65536 for k in ("width", "height")))
		keys.add(key)
	return items


def _capabilities(p):
	supported = p.get("supported")
	issues = p.get("issues", {})
	# Ignore the retired capability in older clients' heartbeats only.
	if isinstance(supported, list) and len(supported) <= len(FEATURES) + 1:
		supported = [k for k in supported if k != "clipboard"]
		if isinstance(issues, dict):
			issues = {k: v for k, v in issues.items() if k != "clipboard"}
	require(isinstance(supported, list) and len(supported) <= len(FEATURES))
	require(all(isinstance(f, str) and f in FEATURES for f in supported))
	require(
		isinstance(issues, dict)
		and all(k in supported and isinstance(v, str) and v in ISSUES for k, v in issues.items())
	)
	return {"supported": sorted(set(supported)), "issues": issues,
		"displays": _displays(p.get("displays", [])), "screen_v2": p.get("screen_v2") is True}


def _hardware(data):
	require(isinstance(data, dict) and data and set(data) <= set(SECTIONS))
	require(len(_json(data).encode()) <= MAX_HARDWARE, "TOO_LARGE")
	for section, values in data.items():
		rows = values if isinstance(values, list) else [values]
		require(1 <= len(rows) <= (1024 if section == "identifiers" else 32))
		for row in rows:
			require(isinstance(row, dict) and 1 <= len(row) <= 32)
			for k, v in row.items():
				_string(k, 64)
				require(not re.search(r"passw|secret|token|api.?key|cookie|密码|令牌|密钥", k, re.I))
				require(isinstance(v, str | int | float | bool))
				if isinstance(v, str):
					_string(v, 512, True)
	return data


def _image():
	files = frappe.request.files
	require(len(files.getlist("image")) == 1 and set(files.keys()) == {"image"}, "BAD_IMAGE")
	upload = files["image"]
	raw = upload.stream.read(MAX_IMAGE + 1)
	require(0 < len(raw) <= MAX_IMAGE, "TOO_LARGE")
	try:
		with Image.open(io.BytesIO(raw), formats=["JPEG", "PNG"]) as im:
			require(im.width * im.height <= 12_000_000 and max(im.size) <= 8192, "TOO_LARGE")
			require(
				not getattr(im, "is_animated", False) and upload.mimetype == Image.MIME[im.format],
				"BAD_IMAGE",
			)
			im.load()
			result = ImageOps.exif_transpose(im).convert("RGBA" if "A" in im.getbands() else "RGB")
			result.info.clear()
			buf = io.BytesIO()
			result.save(buf, format="PNG")
	except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError, SyntaxError):
		raise Problem("BAD_IMAGE") from None
	require(buf.tell() <= MAX_IMAGE, "TOO_LARGE")
	return buf.getvalue()


def _picture_file(d, s):
	name = s.get("attachment")
	if not name or not frappe.db.exists("File", name):
		return None
	f = frappe.get_doc("File", name)
	if not (
		f.is_private
		and f.attached_to_doctype == DEVICE
		and f.attached_to_name == d.name
		and (f.file_name or "").startswith("fj-device-" + s["id"])
		and (f.file_url or "").startswith("/private/files/")
	):
		# A moved File must never block revocation or cause deletion of another document's file.
		return None
	return f


def _store_picture(d, s, raw):
	# Only the expiring Redis entry holds the per-image key. Even the File URL yields ciphertext.
	key = Fernet.generate_key()
	file = frappe.get_doc(
		dict(
			doctype="File",
			file_name="fj-device-" + s["id"] + ".bin",
			attached_to_doctype=DEVICE,
			attached_to_name=d.name,
			is_private=1,
			content=Fernet(key).encrypt(raw),
		)
	)
	file.insert(ignore_permissions=True)
	s["attachment"] = file.name
	s["bytes"] = len(raw)
	return {"key": key}


def _erase(d, s):
	if s.get("attachment"):
		f = _picture_file(d, s)
		if f:
			frappe.delete_doc("File", f.name, ignore_permissions=True, delete_permanently=True)
	_retire(_cache_key(d.name, s["id"]))


def _deadline(s):
	until = s["expires"]
	if s["state"] in ("connecting", "active"):
		until = min(until, s["desk_seen"] + LEASE, s["device_seen"] + LEASE)
	return until


def _online(d, now):
	return bool(
		d.binding == "Bound"
		and d.enabled
		and d.last_seen
		and (now - get_datetime(d.last_seen)).total_seconds() < ONLINE
	)


def _save(d, sessions, now, fields=None):
	deadlines = [_deadline(s) for s in sessions.values()]
	if d.binding == "Pending":
		deadlines.append(_clock(get_datetime(d.pair_until)))
	deadline = now + timedelta(seconds=min(deadlines) - _clock(now)) if deadlines else None
	changes = dict(fields or {}, sessions_json=_json(sessions), next_expiry=deadline)
	for key, val in changes.items():
		d.set(key, val)
	frappe.db.set_value(DEVICE, d.name, changes, update_modified=False)


def _expire(d, sessions, now):
	dirty = False
	if d.binding == "Pending" and get_datetime(d.pair_until) <= now:
		_retire(_cache_key(d.name, "approval"))
		_audit(d.account, d.name, "expired", auth="pair_timeout")
		frappe.db.delete(DEVICE, {"name": d.name})
		return False
	for f, s in list(sessions.items()):
		if _deadline(s) <= _clock(now):
			_erase(d, s)
			del sessions[f]
			_audit(d.account, d.name, "expired", f, s["id"], auth="expired")
			dirty = True
	if dirty:
		_save(d, sessions, now)
	return True


def _basic(d, now):
	return dict(
		uuid=d.name,
		name=d.device_name,
		remark=d.remark or "",
		version=d.client_version,
		registered=_stamp(d.registered_at),
		last_seen=_stamp(d.last_seen),
		online=_online(d, now),
		binding=d.binding,
		enabled=bool(d.enabled),
		pair_until=_stamp(d.pair_until),
		approved=bool(d.binding == "Pending" and _cached(_cache_key(d.name, "approval"))),
	)


def _summary(d, sessions, now, device=False):
	summary = _basic(d, now)
	cap = _dict(d.capabilities)
	features = {}
	for f in FEATURES:
		s = sessions.get(f)
		running = bool(s and s["state"] in ("active", "connecting", "shared"))
		authorized = running or (f == "hardware" and bool(d.hardware_at))
		x = dict(
			supported=f in cap.get("supported", []),
			authorized=authorized,
			active=bool(s and s["state"] in ("connecting", "active")),
			error=cap.get("issues", {}).get(f),
			state="idle",
		)
		if s:
			mine = device or not s.get("viewer") or hmac.compare_digest(s["viewer"], _viewer())
			x.update(
				{
					k: v
					for k, v in s.items()
					if k in ("id", "state", "kind", "bytes", "attachments", "quality", "display", "filename", "origin", "audio_requested", "system_audio")
				}
			)
			x.update(mine=mine, remaining=max(0, _deadline(s) - _clock(now)))
		features[f] = x
	summary["features"] = features
	if not device:
		summary["screen_v2"] = cap.get("screen_v2") is True
		summary["displays"] = cap.get("displays", []) if summary["online"] else []
		summary.update(hardware=_dict(d.hardware), hardware_at=_stamp(d.hardware_at))
	return summary


def _register(p, name, user, now, presence=False):
	_rate("register:" + user, 15, 300)
	digest = _key("X-FJ-Device-Key")
	if presence:
		require(set(p) <= {"account", "uuid", "action", "version", "supported"}, "INVALID_INPUT")
	else:
		require(p.get("confirmed") is True, "CONSENT_REQUIRED")
	require(not frappe.db.exists(DEVICE, name), "UUID_IN_USE")
	require(not frappe.db.exists(DEVICE, {"credential_hash": digest}), "KEY_IN_USE")
	cap = _capabilities(p)
	require(p.get("account") == user, "DENIED")
	d = frappe.get_doc(
		dict(
			doctype=DEVICE,
			device_uuid=name,
			account=user,
			owner=user,
			enabled=1,
			binding="Bound" if presence else "Pending",
			device_name=("电脑 " + name[:6].upper()) if presence else _string(p.get("name"), 80),
			client_version=_string(p.get("version"), 32),
			capabilities=_json(cap),
			registered_at=now,
			credential_hash=digest,
			pair_until=None if presence else now + timedelta(minutes=5),
		)
	)
	d.flags.fj_device_service = True
	d.insert(ignore_permissions=True)
	_save(d, {}, now)
	if presence:
		_audit(user, name, "sign_in_device", device=True, auth="online")
		return dict(uuid=name, binding="Bound")
	_audit(user, name, "register", device=True, auth="pending")
	return dict(uuid=name, expires_in=300, binding="Pending")


def _file_meta(p):
	name = _string(p.get("filename"), 180)
	require(name not in (".", "..") and not re.search(r'[\\/:*?"<>|]', name), "BAD_FILENAME")
	size = p.get("bytes")
	require(type(size) is int and 0 < size <= MAX_FILE, "TOO_LARGE")
	return {"filename": name, "bytes": size}


def _sdp(value, feature, answer=False, system_audio=False):
	# Exactly one display and optionally one approved playback track. Desk receives only.
	require(isinstance(value, str) and value.startswith("v=0") and len(value.encode()) <= 65536, "BAD_SDP")
	sections = re.split(r"(?m)^m=", value)[1:]
	kinds = ["video"] if feature == "screen" else ["application"]
	if system_audio:
		require(feature == "screen", "BAD_SDP")
		kinds.append("audio")
	require(
		[part.partition(" ")[0] for part in sections] == kinds
		and "a=fingerprint:" in value
		and "a=candidate:" in value
		and "a=ice-ufrag:" in value
		and "a=ice-pwd:" in value,
		"BAD_SDP",
	)
	if feature == "screen":
		direction = "a=recvonly" if answer else "a=sendonly"
		directions = ("a=recvonly", "a=sendonly", "a=sendrecv", "a=inactive")
		for part in sections:
			require([line for line in part.splitlines() if line in directions] == [direction], "BAD_SDP")
		require([line for line in value.splitlines() if line in directions] == [direction] * len(kinds), "BAD_SDP")
	return value


def _direct(f, s):
	return f in RTC or (f == "text" and s.get("kind") == "bundle")


def _payload(d, f, s, p, t):
	if f == "text" and p.get("kind") == "bundle":
		require(type(p.get("attachments")) is int and 1 <= p["attachments"] <= 20)
		require(type(p.get("bytes")) is int and 4 < p["bytes"] <= MAX_FILE, "TOO_LARGE")
		require("text" not in p and "filename" not in p)
		s.update(kind="bundle", attachments=p["attachments"], bytes=p["bytes"])
	if _direct(f, s):
		require(p.get("visible") is True, "CONSENT_REQUIRED")
		if f == "file":
			meta = _file_meta(p)
			if s.get("filename"):
				require(all(meta[k] == s[k] for k in meta), "FILE_CHANGED")
			s.update(meta)
		with_audio = p.get("system_audio", False)
		require(type(with_audio) is bool)
		if with_audio:
			require(f == "screen" and s.get("audio_requested") is True, "CONSENT_REQUIRED")
		offer = _sdp(p.get("sdp"), f, system_audio=with_audio)
		if f == "screen":
			s["system_audio"] = with_audio
		s.update(state="connecting", desk_seen=t, device_seen=t, expires=t + 1800)
		_put(_cache_key(d.name, s["id"]), {"offer": offer}, 1800)
		return
	kind = p.get("kind")
	require(
		(kind == "image" and f == "screenshot")
		or (kind == "text" and f == "text")
	)
	if kind == "image":
		payload = _store_picture(d, s, _image())
	else:
		text = p.get("text")
		require(isinstance(text, str) and text.strip() and "\x00" not in text)
		require(len(text.encode()) <= MAX_TEXT, "TOO_LARGE")
		payload = {"text": text}
		s["bytes"] = len(text.encode())
	s.update(kind=kind, state="shared", expires=t + LIFETIME)
	_put(_cache_key(d.name, s["id"]), payload, LIFETIME)


def _read(d, s, action, p, f, t):
	key = _cache_key(d.name, s["id"])
	data = _cached(key)
	require(data, "EXPIRED")
	if action == "answer":
		require(_direct(f, s) and s["state"] == "connecting", "STATE")
		_put(key, {"answer": _sdp(p.get("sdp"), f, answer=True, system_audio=s.get("system_audio", False))}, s["expires"] - t)
		s.update(state="active", desk_seen=t)
		return {"accepted": True}
	if action == "receive_answer":
		require(_direct(f, s) and s["state"] == "active" and "answer" in data, "STATE")
		return {"sdp": data["answer"]}
	if _direct(f, s):
		require(s["state"] == "connecting" and "offer" in data, "STATE")
		return {"sdp": data["offer"]}
	require(s["state"] == "shared", "STATE")
	if s["kind"] == "text":
		return {"kind": "text", "text": data["text"]}
	file = _picture_file(d, s)
	require(file, "EXPIRED")
	encrypted = file.get_content()
	try:
		raw = Fernet(data["key"]).decrypt(encrypted, ttl=LIFETIME)
	except InvalidToken:
		raise Problem("EXPIRED") from None
	return {"kind": "image", "png": base64.b64encode(raw).decode("ascii")}


def _sharing(d, p, sessions, now, action, device):
	f = p.get("feature")
	require(isinstance(f, str) and f in FEATURES)
	t = _clock(now)
	s = sessions.get(f)
	auth = ""
	reason = ""
	extra = {}
	changes = {}
	cap = _dict(d.capabilities)
	if action == "request":
		require(not device, "DENIED")
		require(_online(d, now), "OFFLINE")
		require(f in cap.get("supported", []), "UNSUPPORTED")
		require(not s, "BUSY")
		s = dict(
			id=uuid.uuid4().hex,
			state="requested",
			expires=t + 120,
			origin="desk",
			viewer=_viewer(),
		)
		if f == "screen":
			modern = cap.get("screen_v2") is True
			s["quality"] = p.get("quality", "auto" if modern else "balanced")
			require(s["quality"] in ("low", "balanced", "high", "auto"))
			s["audio_requested"] = p.get("audio_requested", modern)
			require(type(s["audio_requested"]) is bool)
			require(modern or (s["quality"] != "auto" and not s["audio_requested"]), "UNSUPPORTED")
		if f in ("screen", "screenshot") and p.get("display_key") is not None:
			selected = next((row for row in cap.get("displays", []) if row["key"] == p["display_key"]), None)
			require(selected, "STALE_DISPLAY")
			s["display"] = selected
		sessions[f] = s
		auth = "pending"
	elif action == "clear_hardware" or (action == "withdraw" and f == "hardware" and not p.get("session_id")):
		require(f == "hardware")
		if s:
			del sessions[f]
		changes.update(hardware=None, hardware_at=None)
		auth = "revoked"
	else:
		require(s and p.get("session_id") == s["id"], "STALE_SESSION")
		if action == "share":
			require(device, "DENIED")
			if s.get("display"):
				require(s["display"] in cap.get("displays", []), "STALE_DISPLAY")
			require(s["state"] == "requested", "STATE")
			require(p.get("confirmed") is True, "CONSENT_REQUIRED")
			require(f in cap.get("supported", []), "UNSUPPORTED")
			if f == "hardware":
				changes.update(hardware=_json(_hardware(p.get("hardware"))), hardware_at=now)
				del sessions[f]
			else:
				_payload(d, f, s, p, t)
			auth = "granted"
		elif action in ("stop", "withdraw", "decline", "failure"):
			if action == "decline":
				require(s["state"] == "requested", "STATE")
			if action == "failure" or (action == "stop" and p.get("reason")):
				reason = p.get("reason")
				require(isinstance(reason, str) and reason in ISSUES)
			auth = "denied" if action == "decline" else "stopped"
			if (f == "file" or s.get("kind") == "bundle") and s["state"] == "active" and p.get("completed") is True and action == "stop":
				auth = "received"
			_erase(d, s)
			del sessions[f]
		elif action in ("read", "answer", "receive_answer"):
			if not device:
				require(s.get("viewer") and hmac.compare_digest(s["viewer"], _viewer()), "VIEWER_ONLY")
			extra = _read(d, s, action, p, f, t)
		else:
			raise Problem("STATE")
	sid = s["id"] if s else ""
	if action not in ("read", "receive_answer"):
		_save(d, sessions, now, changes)
	_audit(d.account, d.name, action, f, sid, device=device, auth=auth, reason=reason)
	return {"session_id": sid, **extra}


def _manage(d, sessions, action, p, now):
	changes = {}
	auth = ""
	if action in ("bind", "confirm_binding"):
		require(d.binding == "Pending", "STATE")
		require(p.get("confirmed") is True, "CONSENT_REQUIRED")
		key = _cache_key(d.name, "approval")
		if action == "bind":
			_put(key, _viewer(), 300)
			_audit(d.account, d.name, "bind", auth="approved")
			return _basic(d, now)
		require(_cached(key), "STATE")
		changes.update(binding="Bound", pair_until=None)
		auth = "approved"
		_retire(key)
	elif action == "rename":
		changes.update(remark=_string(p.get("remark"), 400, True))
	elif action == "enable":
		require(d.binding == "Bound", "STATE")
		changes.update(enabled=1, last_seen=None)
	else:
		require(action in ("disable", "revoke", "unbind", "release"))
		require(d.binding != "Unbound", "STATE")
		if action == "disable":
			require(d.binding == "Bound", "STATE")
		for f, s in sessions.items():
			_erase(d, s)
			_audit(d.account, d.name, "stop", f, s["id"], auth="revoked")
		sessions.clear()
		changes.update(enabled=0, hardware=None, hardware_at=None)
		if action != "disable":
			_retire(_cache_key(d.name, "approval"))
			changes.update(
				modified=now,
				binding="Revoked" if action == "revoke" else "Unbound",
				credential_hash=None,
				pair_until=None,
				capabilities="{}",
			)
			auth = "revoked"
	_save(d, sessions, now, changes)
	_audit(d.account, d.name, action, device=action in ("release", "confirm_binding"), auth=auth)
	return _basic(d, now)


def _dispatch(user, action, p, device, name):
	now = now_datetime()
	if action == "list":
		rows = frappe.get_all(
			DEVICE,
			filters={"owner": user, "account": user, "binding": ["!=", "Unbound"]},
			fields=[
				"name",
				"device_name",
				"remark",
				"client_version",
				"registered_at",
				"last_seen",
				"binding",
				"enabled",
				"pair_until",
			],
			order_by="creation desc",
		)
		return {
			"devices": [
				_basic(r, now) for r in rows if r.binding != "Pending" or get_datetime(r.pair_until) > now
			]
		}
	if action in ("register", "sign_in_device"):
		return _register(p, name, user, now, presence=action == "sign_in_device")
	# One row lock serializes simultaneous consent, cancellation, expiry and upload.
	row = frappe.db.get_value(DEVICE, {"name": name, "account": user}, "name", for_update=True)
	require(row, "NOT_FOUND")
	d = frappe.get_doc(DEVICE, name, for_update=True)
	require(d.account == user and d.owner == user, "NOT_FOUND")
	if device:
		require(
			d.credential_hash and hmac.compare_digest(d.credential_hash, _key("X-FJ-Device-Key")),
			"DEVICE_AUTH",
		)
	sessions = _dict(d.sessions_json)
	if not _expire(d, sessions, now):
		return {"expired": True}
	if action == "audit":
		return {
			"events": frappe.get_all(
				LOG,
				filters={"account": user},
				or_filters={"source_device": name, "target_device": name},
				fields=[
					"occurred_at",
					"source_device",
					"target_device",
					"feature",
					"operation",
					"session_id",
					"authorization",
					"outcome",
					"reason",
				],
				order_by="creation desc",
				limit_page_length=40,
			)
		}
	if action == "detail":
		viewer = _viewer()
		live = False
		for s in sessions.values():
			if (
				s["state"] in ("active", "connecting")
				and s.get("viewer") == viewer
				and s["id"] == p.get("live")
			):
				s["desk_seen"] = _clock(now)
				live = True
		if live:
			_save(d, sessions, now)
		return _summary(d, sessions, now)
	if action in ("bind", "confirm_binding", "enable", "disable", "rename", "revoke", "release", "unbind"):
		return _manage(d, sessions, action, p, now)
	if action == "heartbeat" and d.binding == "Pending":
		return _basic(d, now)
	require(d.binding == "Bound" and d.enabled, "DISABLED")
	if action == "heartbeat":
		fields = {"last_seen": now}
		if "version" in p:
			fields["client_version"] = _string(p["version"], 32)
		if "supported" in p:
			fields["capabilities"] = _json(_capabilities(p))
		live = p.get("live", [])
		require(isinstance(live, list) and len(live) <= 2)
		for s in sessions.values():
			if s["state"] in ("active", "connecting") and s["id"] in live:
				s["device_seen"] = _clock(now)
		_save(d, sessions, now, fields)
		return _summary(d, sessions, now, device=True)
	return _sharing(d, p, sessions, now, action, device)


@frappe.whitelist(methods=["GET"])
def device_context():
	"""Bootstrap the signed-in desktop client. Credentials stay in the native process."""
	from frappe.sessions import get_csrf_token
	frappe.local.response_headers["Cache-Control"] = "private, no-store"
	user = frappe.session.user
	if (not user or user == "Guest" or "Desk User" not in frappe.get_roles(user)
		or frappe.get_request_header("X-FJ-Client") != "desktop"
		or frappe.get_request_header("Origin") not in (None, frappe.request.host_url.rstrip("/"))):
		frappe.throw("Access denied", frappe.PermissionError)
	return {"account": user, "csrf": get_csrf_token(), "protocol": 2, "auto_presence": True}


@frappe.whitelist(methods=["POST"])
def exchange(packet=None):
	"""Single POST entry. No RPC method names, local paths or commands supplied by peers."""
	user = frappe.session.user
	name = ""
	action = "invalid"
	device = False
	if frappe.local.response is not None:
		frappe.local.response_headers["Cache-Control"] = "no-store"
	frappe.form_dict.pop("packet", None)
	try:
		require(
			user
			and user != "Guest"
			and "Desk User" in frappe.get_roles(user)
			and frappe.db.get_value("User", user, "enabled"),
			"DENIED",
		)
		_rate("call:" + user, 360, 60)
		require(not frappe.request.args, "POST_ONLY")
		if isinstance(packet, str):
			require(len(packet.encode()) <= MAX_PACKET, "TOO_LARGE")
			packet = json.loads(packet)
		require(isinstance(packet, dict))
		is_hw = packet.get("action") == "share" and packet.get("feature") == "hardware"
		require(len(_json(packet).encode()) <= (HARDWARE_PACKET if is_hw else MAX_PACKET), "TOO_LARGE")
		op = packet.get("action")
		require(isinstance(op, str) and op in DESK_CALLS | DEVICE_CALLS)
		action = op
		device = action in DEVICE_CALLS
		require(device or not frappe.get_request_header("X-FJ-Device-Key"), "WRONG_ROLE")
		if action != "list":
			val = packet.get("uuid")
			require(
				isinstance(val, str)
				and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", val)
			)
			name = val
		if frappe.request.files:
			require(
				action == "share"
				and packet.get("kind") == "image"
				and packet.get("feature") == "screenshot",
				"BAD_IMAGE",
			)
		data = _dispatch(user, action, packet, device, name)
		return {"ok": True, "data": data}
	except (Problem, ValueError, TypeError, RecursionError, frappe.DuplicateEntryError) as exc:
		code = str(exc) if isinstance(exc, Problem) else "INVALID_INPUT"
	except Exception as exc:
		# Never include request fields, headers, SDP or document contents in error logs.
		frappe.logger("device_service").error("device operation %s failed (%s)", action, type(exc).__name__)
		code = "SERVICE_ERROR"
	frappe.db.rollback()
	if name and code not in ("RATE_LIMIT", "DENIED"):
		# A failed authorization is only visible to the calling account.
		feature = packet.get("feature")
		_audit(user, name, action, feature if feature in FEATURES else "", device=device, reason=code)
	return {"ok": False, "code": code}


def cleanup_expired():
	"""Batched cleanup, also checked synchronously on every device operation."""
	names = frappe.get_all(
		DEVICE,
		filters={"next_expiry": ["<=", now_datetime()]},
		pluck="name",
		order_by="next_expiry asc",
		limit_page_length=200,
	)
	for name in names:
		try:
			d = frappe.get_doc(DEVICE, name, for_update=True)
			_expire(d, _dict(d.sessions_json), now_datetime())
			frappe.db.commit()
		except Exception as exc:
			frappe.db.rollback()
			frappe.logger("device_service").error("device expiry failed (%s)", type(exc).__name__)


def purge_audit():
	cutoff = now_datetime() - timedelta(days=90)
	frappe.db.delete(LOG, {"occurred_at": ["<", cutoff]})
	frappe.db.delete(DEVICE, {"binding": "Unbound", "modified": ["<", cutoff]})
