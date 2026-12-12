from datetime import datetime, timezone


class ApiError(Exception):
    def __init__(self, message, status=400, *, code=None, details=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.details = details or {}

    def payload(self):
        result = {"error": str(self)}
        if self.code:
            result["code"] = self.code
        result.update(self.details)
        return result


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def find(items, item_id, label):
    for item in items:
        if item["id"] == item_id:
            return item
    raise ApiError(f"找不到{label}", 404)


def text_field(value, label, limit, *, optional=False):
    if optional and value is None:
        return ""
    if not isinstance(value, str) or len(value.strip()) > limit or (not optional and not value.strip()):
        raise ApiError(f"{label}必须是有效文字（最多 {limit} 字）")
    return value.strip()


def boolean(value, label):
    if type(value) is not bool:
        raise ApiError(f"{label}必须为布尔值")
    return value
