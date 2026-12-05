const PREVIEW_WIDTH = 550;
const VIEWPORT_MARGIN = 12;
const IMAGE_GAP = 12;

export function mountOzonImageHoverPreview(container, {
	selector, getPlacement, canPreview = () => true, keepOnLeave = () => false,
}) {
	const preview = new Image();
	preview.className = "ozon-picture-outside-preview";
	preview.dataset.outsidePreview = "";
	preview.popover = "manual";
	preview.alt = "";
	preview.setAttribute("aria-hidden", "true");
	container.append(preview);

	const events = new AbortController();
	const options = { signal: events.signal };
	let source = null;
	const hide = () => {
		source = null;
		if (preview.matches(":popover-open")) preview.hidePopover();
		preview.removeAttribute("data-dismiss-on-enter");
	};
	const position = () => {
		if (!source?.isConnected || !source.getClientRects().length || !canPreview()) return hide();
		if (!preview.naturalHeight) return;
		const ratio = preview.naturalWidth / preview.naturalHeight;
		const { clientWidth, clientHeight } = document.documentElement;
		const { edge, x, y, fitOnSide, maxWidth = PREVIEW_WIDTH } = getPlacement(source);
		const available = fitOnSide ? (edge === "left" ? x : clientWidth - x) - IMAGE_GAP - VIEWPORT_MARGIN
			: clientWidth - 2 * VIEWPORT_MARGIN;
		const width = Math.min(PREVIEW_WIDTH, maxWidth, available,
			(clientHeight - 2 * VIEWPORT_MARGIN) * ratio);
		if (width <= 0) return hide();
		const height = width / ratio;
		const clamp = (coordinate, size, limit) =>
			Math.max(VIEWPORT_MARGIN, Math.min(coordinate, limit - size - VIEWPORT_MARGIN));
		const left = edge === "left" ? x - IMAGE_GAP - width : edge === "right" ? x + IMAGE_GAP : x;
		Object.assign(preview.style, {
			width: `${width}px`,
			left: `${clamp(left, width, clientWidth)}px`,
			top: `${clamp(y - height / 2, height, clientHeight)}px`,
		});
		if (!preview.matches(":popover-open")) preview.showPopover();
	};
	container.addEventListener("pointerover", event => {
		if (event.pointerType === "touch" || !canPreview()) return;
		const image = event.target.closest(selector);
		if (!image || image === source) return;
		hide();
		source = image;
		preview.toggleAttribute("data-dismiss-on-enter", keepOnLeave(image));
		preview.src = image.currentSrc || image.src;
		if (preview.complete) position();
	}, options);
	container.addEventListener("pointerout", event => {
		if (event.target === source && !preview.hasAttribute("data-dismiss-on-enter")) hide();
	}, options);
	preview.addEventListener("pointerenter", event => {
		if (event.pointerType !== "touch" && preview.hasAttribute("data-dismiss-on-enter")) hide();
	}, options);
	preview.addEventListener("load", position, options);
	preview.addEventListener("error", hide, options);
	window.addEventListener("resize", position, options);
	window.addEventListener("scroll", () => {
		if (preview.hasAttribute("data-dismiss-on-enter")) position();
		else hide();
	}, { ...options, capture: true });
	window.addEventListener("blur", hide, options);
	return {
		hide,
		hideWithin(section) { if (source && section.contains(source)) hide(); },
		destroy() {
			hide();
			events.abort();
			preview.remove();
		},
	};
}
