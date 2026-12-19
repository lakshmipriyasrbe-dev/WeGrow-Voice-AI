from typing import Any
from fastapi import Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.utils.logging import get_logger
from app.utils.privacy import redact_pii_from_text, sanitize_log_payload

logger = get_logger("wegrow.ai_engine.exceptions")


class AiEngineError(Exception):
    """Base structured exception for WeGrow FastAPI AI Engine."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 400,
        code: str = "AI_ENGINE_ERROR",
        details: Any = None,
    ) -> None:
        safe_msg = redact_pii_from_text(message)
        super().__init__(safe_msg)
        self.message = safe_msg
        self.status_code = status_code
        self.code = code
        self.details = sanitize_log_payload(details) if details is not None else None


async def ai_engine_error_handler(_request: Request, exc: AiEngineError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "error": {
                "code": exc.code,
                "message": exc.message,
                "details": exc.details,
            }
        },
    )


async def validation_error_handler(
    _request: Request, exc: RequestValidationError
) -> JSONResponse:
    sanitized_issues = sanitize_log_payload(exc.errors())
    return JSONResponse(
        status_code=422,
        content={
            "error": {
                "code": "VALIDATION_ERROR",
                "message": "Request validation failed.",
                "details": sanitized_issues,
            }
        },
    )


async def unhandled_error_handler(_request: Request, exc: Exception) -> JSONResponse:
    logger.error(
        "Unhandled AI Engine exception",
        extra={"details": {"exceptionType": type(exc).__name__}},
    )
    return JSONResponse(
        status_code=500,
        content={
            "error": {
                "code": "INTERNAL_SERVER_ERROR",
                "message": "An unexpected AI engine error occurred.",
                "details": None,
            }
        },
    )

