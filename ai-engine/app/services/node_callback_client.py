import asyncio
import hashlib
import json
import random
import re
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable
from urllib.parse import urlparse

import httpx

from app.config.settings import Settings, is_valid_shared_secret
from app.schemas.telephony import NormalizedTelephonyEvent
from app.utils.exceptions import AiEngineError
from app.utils.internal_auth import build_signed_hmac_headers
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.node_callback")

RETRYABLE_HTTP_STATUS_CODES: frozenset[int] = frozenset({408, 429, 500, 502, 503, 504})
NON_RETRYABLE_HTTP_STATUS_CODES: frozenset[int] = frozenset({400, 401, 403, 404, 409, 422})
DEFAULT_RETRY_DELAYS_SECONDS: tuple[float, ...] = (0.5, 1.5, 3.5)
ISO_TIMESTAMP_WITH_TZ_REGEX = re.compile(
    r"^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$"
)


def canonicalize_iso_timestamp(value: datetime | str) -> str:
    """
    Canonicalizes a valid timezone-aware ISO-8601 timestamp to UTC millisecond format
    `YYYY-MM-DDTHH:MM:SS.mmmZ`. Rejects naive or malformed timestamps fail-closed.
    """
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("Timestamp datetime must be timezone-aware.")
        utc_dt = value.astimezone(timezone.utc)
        ms = utc_dt.microsecond // 1000
        return utc_dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms:03d}Z"

    if not isinstance(value, str):
        raise ValueError("Timestamp must be an ISO-8601 string or timezone-aware datetime.")

    cleaned = value.strip()
    if not cleaned or not ISO_TIMESTAMP_WITH_TZ_REGEX.match(cleaned):
        raise ValueError(f"Malformed ISO-8601 timestamp '{cleaned}'.")

    parsed_input = cleaned[:-1] + "+00:00" if cleaned[-1] in ("Z", "z") else cleaned
    parsed_input = parsed_input.replace("t", "T")
    try:
        dt = datetime.fromisoformat(parsed_input)
    except ValueError as exc:
        raise ValueError(f"Invalid ISO-8601 timestamp '{cleaned}'.") from exc

    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError(f"Timestamp '{cleaned}' must include explicit UTC or offset.")

    utc_dt = dt.astimezone(timezone.utc)
    ms = utc_dt.microsecond // 1000
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms:03d}Z"


def compute_canonical_webhook_payload_hash(event: NormalizedTelephonyEvent | dict[str, Any]) -> str:
    """
    Computes sorted-key canonical JSON SHA-256 (lowercase 64-hex) matching Node.js
    ProviderWebhookEvent.computeCanonicalWebhookPayloadHash byte-for-byte.
    """
    data = event.model_dump(mode="python") if isinstance(event, NormalizedTelephonyEvent) else dict(event)
    raw_ts = data.get("eventTimestamp")
    event_ts_str = canonicalize_iso_timestamp(raw_ts)

    normalized = {
        "callSessionId": str(data.get("callSessionId") or "").strip(),
        "durationSeconds": (
            None if data.get("durationSeconds") is None else int(data["durationSeconds"])
        ),
        "eventTimestamp": event_ts_str,
        "eventType": str(data.get("eventType") or "").strip(),
        "failureCode": (
            None if data.get("failureCode") is None else str(data["failureCode"]).strip()
        ),
        "failureReason": (
            None if data.get("failureReason") is None else str(data["failureReason"]).strip()
        ),
        "hangupCause": (
            None if data.get("hangupCause") is None else str(data["hangupCause"]).strip()
        ),
        "providerCallId": str(data.get("providerCallId") or "").strip(),
        "providerEventId": str(data.get("providerEventId") or "").strip(),
        "providerName": str(data.get("providerName") or "").strip(),
        "sequenceNumber": int(data["sequenceNumber"]),
        "telephonyState": str(data.get("telephonyState") or "").strip(),
    }
    serialized = json.dumps(normalized, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _validate_callback_url(callback_url: str) -> tuple[str, str]:
    cleaned = str(callback_url or "").strip()
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise AiEngineError(
            "Invalid Node callback URL configuration.",
            status_code=503,
            code="INVALID_NODE_CALLBACK_URL",
        )
    path_with_query = parsed.path or "/"
    if parsed.query:
        path_with_query = f"{path_with_query}?{parsed.query}"
    return cleaned, path_with_query


class NodeCallbackClient:
    """
    HMAC-SHA256 authenticated client delivering normalized telephony events to
    Node.js `POST /api/internal/call-events` with bounded retries and fresh nonces.
    Never logs secrets, signatures, or raw destination phone numbers.
    """

    def __init__(
        self,
        *,
        settings: Settings | None = None,
        http_client: httpx.AsyncClient | None = None,
        sleep_fn: Callable[[float], Awaitable[None]] = asyncio.sleep,
        retry_delays: tuple[float, ...] = DEFAULT_RETRY_DELAYS_SECONDS,
        jitter_ratio: float = 0.15,
    ) -> None:
        self._settings = settings or Settings(_env_file=None)
        self._http_client = http_client
        self._sleep = sleep_fn
        self._retry_delays = retry_delays
        self._jitter_ratio = max(0.0, float(jitter_ratio))

    def build_signed_delivery(
        self,
        event: NormalizedTelephonyEvent,
        *,
        callback_url: str | None = None,
    ) -> dict[str, Any]:
        target_url = callback_url or self._settings.node_callback_url
        cleaned_url, canonical_path = _validate_callback_url(target_url)

        secret = is_valid_shared_secret(self._settings.internal_service_secret)
        if not secret:
            raise AiEngineError(
                "Internal service authentication secret is missing or placeholder for Node callback.",
                status_code=503,
                code="INTERNAL_AUTH_NOT_CONFIGURED",
            )

        body_dict = event.model_dump(mode="json")
        raw_body = json.dumps(body_dict, sort_keys=True, separators=(",", ":")).encode("utf-8")
        headers = build_signed_hmac_headers(
            method="POST",
            path=canonical_path,
            raw_body=raw_body,
            secret=secret,
            correlation_id=event.correlationId or None,
        )
        headers["Content-Type"] = "application/json"

        return {
            "url": cleaned_url,
            "path": canonical_path,
            "rawBody": raw_body,
            "headers": headers,
            "payloadHash": compute_canonical_webhook_payload_hash(event),
        }

    async def send_event(
        self,
        event: NormalizedTelephonyEvent,
        *,
        callback_url: str | None = None,
    ) -> dict[str, Any]:
        max_attempts = max(1, int(self._settings.node_callback_max_attempts))
        timeout_seconds = float(self._settings.node_callback_timeout_seconds)

        owns_client = self._http_client is None
        client = (
            self._http_client
            if self._http_client is not None
            else httpx.AsyncClient(timeout=timeout_seconds)
        )

        try:
            last_error: AiEngineError | None = None

            for attempt in range(1, max_attempts + 1):
                signed = self.build_signed_delivery(event, callback_url=callback_url)
                try:
                    response = await client.post(
                        signed["url"],
                        content=signed["rawBody"],
                        headers=signed["headers"],
                        timeout=timeout_seconds,
                    )
                except (httpx.TimeoutException, httpx.TransportError) as exc:
                    is_timeout = isinstance(exc, httpx.TimeoutException)
                    last_error = AiEngineError(
                        "Timed out sending signed event callback to Node.js."
                        if is_timeout
                        else "Transport error sending signed event callback to Node.js.",
                        status_code=504 if is_timeout else 503,
                        code="NODE_CALLBACK_TIMEOUT" if is_timeout else "NODE_CALLBACK_UNAVAILABLE",
                        details={"attempt": attempt, "providerEventId": event.providerEventId},
                    )
                    logger.warning(
                        "Node callback transport failure",
                        extra={
                            "correlation_id": event.correlationId or None,
                            "details": {
                                "attempt": attempt,
                                "maxAttempts": max_attempts,
                                "providerEventId": event.providerEventId,
                                "code": last_error.code,
                            },
                        },
                    )
                    if attempt < max_attempts:
                        await self._backoff(attempt)
                        continue
                    raise last_error from exc

                if 200 <= response.status_code < 300:
                    try:
                        parsed = response.json()
                    except Exception:
                        parsed = {}
                    return {
                        "delivered": True,
                        "attempts": attempt,
                        "statusCode": response.status_code,
                        "payloadHash": signed["payloadHash"],
                        "response": parsed,
                    }

                if (
                    response.status_code in NON_RETRYABLE_HTTP_STATUS_CODES
                    or response.status_code not in RETRYABLE_HTTP_STATUS_CODES
                ):
                    err_code = "NODE_CALLBACK_REJECTED"
                    try:
                        body_json = response.json()
                        err_code = (
                            body_json.get("code")
                            or (body_json.get("error") or {}).get("code")
                            or err_code
                        )
                    except Exception:
                        pass
                    raise AiEngineError(
                        f"Node callback rejected with status {response.status_code}.",
                        status_code=response.status_code,
                        code=str(err_code),
                        details={"attempt": attempt, "providerEventId": event.providerEventId},
                    )

                last_error = AiEngineError(
                    f"Retryable Node callback response status {response.status_code}.",
                    status_code=response.status_code,
                    code="NODE_CALLBACK_RETRY_EXHAUSTED",
                    details={"attempt": attempt, "providerEventId": event.providerEventId},
                )
                if attempt < max_attempts:
                    await self._backoff(attempt)
                    continue
                raise last_error

            assert last_error is not None
            raise last_error
        finally:
            if owns_client:
                await client.aclose()

    async def _backoff(self, attempt: int) -> None:
        idx = min(max(0, attempt - 1), len(self._retry_delays) - 1)
        base_delay = self._retry_delays[idx]
        if self._jitter_ratio > 0 and base_delay > 0:
            jitter = base_delay * self._jitter_ratio * random.uniform(0.0, 1.0)
            await self._sleep(base_delay + jitter)
        else:
            await self._sleep(base_delay)
