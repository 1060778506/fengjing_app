import click
import frappe
from frappe.commands import pass_context


VIDEO_UPLOAD_PATHS = {
	"/api/method/fengjing_app.fengjing_business.doctype.fengjing_product_capture.fengjing_product_capture.upload_b2b_capture_video",
	"/api/method/fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_product_capture.upload_ozon_capture_video",
}
SHOPIFY_VIDEO_UPLOAD_PATH = (
	"/api/method/fengjing_app.fengjing_business.doctype.fengjing_product_capture"
	".fengjing_product_capture.set_shopify_video"
)


@click.command("serve-capture")
@click.option("--port", type=int, default=8000)
@click.option("--proxy", is_flag=True)
@pass_context
def serve_capture(context, port, proxy):
	"""Run Frappe with disk-backed multipart parsing for capture videos."""
	from frappe import app

	from .fengjing_business.capture_videos import STREAMED_VIDEO_UPLOADS, VIDEO_UPLOAD_OVERHEAD, video_upload_limit

	parse_default = app.make_form_dict

	def parse_request(request):
		request.environ[STREAMED_VIDEO_UPLOADS] = True
		shopify = request.path == SHOPIFY_VIDEO_UPLOAD_PATH
		if (request.method != "POST" or request.mimetype != "multipart/form-data"
			or (not shopify and request.path not in VIDEO_UPLOAD_PATHS)):
			return parse_default(request)
		# Parse the multipart stream directly so Frappe does not cache the entire request body in memory.
		request.max_content_length = video_upload_limit(request, shopify=shopify) + VIDEO_UPLOAD_OVERHEAD
		request.max_form_memory_size = 256 * 1024
		request.max_form_parts = 16
		frappe.local.form_dict = frappe._dict(request.args)
		frappe.local.form_dict.update(request.form)
		frappe.local.form_dict.pop("_", None)

	app.make_form_dict = parse_request
	app.serve(port=port, site=next(iter(context.sites), None), proxy=proxy)


commands = [serve_capture]
