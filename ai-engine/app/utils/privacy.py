import re
from typing import Any

SENSITIVE_KEY_PATTERN = re.compile(
    r"^(rawmobile|normalizedmobile|mobile|mobilenumber|phone|phonenumber|"
    r"studentname|notes|consentevidencecontent|password|passwordhash|"
    r"token|secret|apikey|openai_api_key|authorization|internal_service_secret|"
    r"telephony_auth_token|telephony_webhook_secret|leasetoken|ownertoken)$",
    re.IGNORECASE,
)

MOBILE_KEY_PATTERN = re.compile(r"(mobile|phone)", re.IGNORECASE)
INDIAN_MOBILE_REGEX = re.compile(r"(?:\+?91[\s-]?)?[6-9]\d{9}\b")
LONG_DIGITS_REGEX = re.compile(r"\b\d{10,13}\b")
EMAIL_REGEX = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")
OPENAI_KEY_REGEX = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b")
BEARER_AUTH_REGEX = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)


def mask_mobile_number(mobile: str | None) -> str:
    value = str(mobile or "").strip()
    if not value:
        return "—"
    digits = re.sub(r"\D", "", value)
    if len(digits) < 4:
        return "******"
    last4 = digits[-4:]
    if value.startswith("+91") and len(digits) >= 12:
        return f"+91XXXXXX{last4}"
    return f"XXXXXX{last4}"


def redact_pii_from_text(input_val: Any) -> str:
    if input_val is None:
        return ""
    text = str(input_val)
    text = BEARER_AUTH_REGEX.sub("Bearer [REDACTED_TOKEN]", text)
    text = OPENAI_KEY_REGEX.sub("[REDACTED_API_KEY]", text)
    text = INDIAN_MOBILE_REGEX.sub("[REDACTED_PHONE]", text)
    text = LONG_DIGITS_REGEX.sub("[REDACTED_NUMBER]", text)
    text = EMAIL_REGEX.sub("[REDACTED_EMAIL]", text)
    return text


def sanitize_log_payload(value: Any, depth: int = 0, _seen: set[int] | None = None) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth > 6:
        return "[TRUNCATED]"
    if isinstance(value, str):
        return redact_pii_from_text(value)

    seen = _seen if _seen is not None else set()
    obj_id = id(value)
    if obj_id in seen:
        return "[Circular]"

    if isinstance(value, (list, tuple)):
        seen.add(obj_id)
        try:
            return [sanitize_log_payload(item, depth + 1, seen) for item in list(value)[:50]]
        finally:
            seen.discard(obj_id)

    if isinstance(value, dict):
        seen.add(obj_id)
        try:
            sanitized: dict[str, Any] = {}
            for key, raw_val in value.items():
                key_str = str(key)
                if SENSITIVE_KEY_PATTERN.match(key_str):
                    if MOBILE_KEY_PATTERN.search(key_str) and isinstance(raw_val, str) and raw_val.strip():
                        sanitized[key_str] = mask_mobile_number(raw_val)
                    else:
                        sanitized[key_str] = "[REDACTED]"
                else:
                    sanitized[key_str] = sanitize_log_payload(raw_val, depth + 1, seen)
            return sanitized
        finally:
            seen.discard(obj_id)

    return redact_pii_from_text(value)

