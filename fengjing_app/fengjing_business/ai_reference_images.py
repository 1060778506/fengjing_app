import io
from uuid import uuid4

from PIL import Image, ImageOps


AI_REFERENCE_WIDTH = 800


def ai_temporary_image_filename(extension, *, identifier=None):
	return f"fj-ai-delete-{identifier or uuid4()}.{extension}"


def ai_temporary_image_label(filename):
	return filename.replace("fj-ai-delete-", "fj-ai-需要删除-", 1)


def limit_ai_reference_width(image):
	width = min(image.width, AI_REFERENCE_WIDTH)
	if width == image.width:
		return image
	height = max(1, round(image.height * width / image.width))
	return image.convert("RGBA").resize((width, height), Image.Resampling.LANCZOS)


def resize_ai_redraw_reference(content):
	with Image.open(io.BytesIO(content)) as source:
		image = ImageOps.exif_transpose(source)
		resized = limit_ai_reference_width(image)
		if resized is image:
			return content, source.format
		if source.format == "JPEG":
			resized = resized.convert("RGB")
		output = io.BytesIO()
		resized.save(output, format=source.format)
		return output.getvalue(), source.format
