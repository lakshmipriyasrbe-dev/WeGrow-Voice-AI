import json
import logging
from datetime import datetime, timezone
from typing import Any

from app.utils.privacy import redact_pii_from_text, sanitize_log_payload


class JsonRedactingFormatter(logging.Formatter):
    """Formats every structured log record as sanitized single-line JSON without PII."""

    def format(self, record: logging.LogRecord) -> str:
        raw_details = getattr(record, "details", None)
        payload: dict[str, Any] = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": redact_pii_from_text(record.getMessage()),
        }
        correlation_id = getattr(record, "correlation_id", None)
        if correlation_id:
            payload["correlationId"] = redact_pii_from_text(correlation_id)
        if raw_details is not None:
            payload["details"] = sanitize_log_payload(raw_details)
        if record.exc_info and record.exc_info[1]:
            payload["errorType"] = type(record.exc_info[1]).__name__
            payload["errorMessage"] = redact_pii_from_text(str(record.exc_info[1]))

        return json.dumps(payload, default=str)


def configure_logging(level: str = "INFO") -> logging.Logger:
    logger = logging.getLogger("wegrow.ai_engine")
    logger.setLevel(getattr(logging, level.upper(), logging.INFO))
    logger.propagate = False

    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(JsonRedactingFormatter())
        logger.addHandler(handler)
    else:
        for handler in logger.handlers:
            handler.setFormatter(JsonRedactingFormatter())

    return logger


def get_logger(name: str = "wegrow.ai_engine") -> logging.Logger:
    configure_logging()
    return logging.getLogger(name)

