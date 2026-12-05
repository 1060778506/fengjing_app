from frappe.utils.background_jobs import get_queues_timeout


B2B_REDRAW_QUEUE = "fengjing-b2b-redraw"
OZON_REDRAW_QUEUE = "fengjing-ozon-redraw"


def redraw_queue(queue):
	return queue if queue in get_queues_timeout() else "long"
