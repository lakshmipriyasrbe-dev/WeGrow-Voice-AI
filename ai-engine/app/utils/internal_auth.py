import asyncio
import hashlib
import hmac
import re
import time
import uuid
from typing import Sequence

from app.utils.exceptions import AiEngineError

NONCE_REGEX = re.compile(r"^[A-Za-z0-9_.:-]{16,128}$")
TIMESTAMP_REGEX = re.compile(r"^\d{1,12}$")
HEX_SHA256_REGEX = re.compile(r"^[0-9a-f]{64}$")
DEFAULT_INTERNAL_NONCE_SCOPE = "internal_bridge"
TELEPHONY_WEBHOOK_NONCE_SCOPE = "telephony_webhook"


def generate_nonce(prefix: str = "py_nonce") -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def build_signed_hmac_headers(
    *,
    method: str,
    path: str,
    raw_body: bytes,
    secret: str,
    timestamp: str | None = None,
    nonce: str | None = None,
    correlation_id: str | None = None,
    timestamp_header: str = "X-Internal-Timestamp",
    nonce_header: str = "X-Internal-Nonce",
    signature_header: str = "X-Internal-Signature",
) -> dict[str, str]:
    ts = timestamp if timestamp is not None else str(int(time.time()))
    n = nonce if nonce is not None else generate_nonce()
    body_sha = compute_body_sha256_hex(raw_body)
    canonical = build_canonical_signing_string(
        method=method,
        path=path,
        timestamp=ts,
        nonce=n,
        body_sha256_hex=body_sha,
    )
    sig = compute_hmac_signature_hex(secret, canonical)
    headers = {
        timestamp_header: ts,
        nonce_header: n,
        signature_header: sig,
    }
    if correlation_id:
        headers["X-Correlation-Id"] = correlation_id
    return headers


def compute_body_sha256_hex(raw_body: bytes) -> str:
    return hashlib.sha256(raw_body or b"").hexdigest()


def build_canonical_signing_string(
    *,
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    body_sha256_hex: str,
) -> str:
    """
    Canonical HMAC-SHA256 signing string (identical to Node.js internalServiceAuth.js):
        <METHOD_UPPER>\\n<PATH_WITH_OPTIONAL_QUERY>\\n<EPOCH_SECONDS>\\n<NONCE>\\n<BODY_SHA256_LOWER_HEX>
    """
    return f"{method.upper()}\n{path}\n{timestamp}\n{nonce}\n{body_sha256_hex}"


def compute_hmac_signature_hex(secret: str, canonical_string: str) -> str:
    return hmac.new(
        secret.encode("utf-8"),
        canonical_string.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


class ReplayNonceStore:
    """
    Concurrency-safe, bounded, scope-isolated replay-protection store backed by an asyncio.Lock.
    Keys entries by (scope, nonce) so distinct HMAC boundaries remain isolated and rejects
    duplicate nonces within the same scope until expiration.
    """

    def __init__(self, *, max_entries: int = 50000) -> None:
        self._max_entries = max_entries
        self._lock = asyncio.Lock()
        self._seen: dict[tuple[str, str], float] = {}

    async def check_and_record(
        self,
        nonce: str,
        *,
        ttl_seconds: float,
        scope: str = DEFAULT_INTERNAL_NONCE_SCOPE,
        now: float | None = None,
    ) -> bool:
        current_ts = now if now is not None else time.time()
        expires_at = current_ts + ttl_seconds
        normalized_scope = (scope or DEFAULT_INTERNAL_NONCE_SCOPE).strip()
        cache_key = (normalized_scope, nonce)

        async with self._lock:
            expired_keys = [k for k, exp in self._seen.items() if exp <= current_ts]
            for key in expired_keys:
                self._seen.pop(key, None)

            existing_expiry = self._seen.get(cache_key)
            if existing_expiry is not None and existing_expiry > current_ts:
                return False

            if len(self._seen) >= self._max_entries:
                raise AiEngineError(
                    "Internal replay protection store capacity reached.",
                    status_code=503,
                    code="REPLAY_STORE_CAPACITY_EXCEEDED",
                )

            self._seen[cache_key] = expires_at
            return True

    async def size(self) -> int:
        async with self._lock:
            return len(self._seen)


async def verify_hmac_request_parts(
    *,
    method: str,
    path: str,
    raw_body: bytes,
    timestamp_header: str | None,
    nonce_header: str | None,
    signature_header: str | None,
    valid_secrets: Sequence[str],
    max_skew_seconds: int,
    nonce_store: ReplayNonceStore,
    scope: str = DEFAULT_INTERNAL_NONCE_SCOPE,
    now_epoch: float | None = None,
) -> dict[str, str]:
    if not valid_secrets:
        raise AiEngineError(
            "Internal service authentication is not configured.",
            status_code=503,
            code="INTERNAL_AUTH_NOT_CONFIGURED",
        )

    if not timestamp_header or not nonce_header or not signature_header:
        raise AiEngineError(
            "Missing required internal authentication headers.",
            status_code=401,
            code="MISSING_INTERNAL_SIGNATURE",
        )

    timestamp_str = timestamp_header.strip()
    nonce_str = nonce_header.strip()
    signature_str = signature_header.strip().lower()

    if not TIMESTAMP_REGEX.match(timestamp_str):
        raise AiEngineError(
            "Invalid internal authentication timestamp format.",
            status_code=401,
            code="INVALID_INTERNAL_TIMESTAMP",
        )

    if not NONCE_REGEX.match(nonce_str):
        raise AiEngineError(
            "Invalid internal authentication nonce format.",
            status_code=401,
            code="INVALID_INTERNAL_NONCE",
        )

    if not HEX_SHA256_REGEX.match(signature_str):
        raise AiEngineError(
            "Malformed internal HMAC signature.",
            status_code=401,
            code="INVALID_INTERNAL_SIGNATURE",
        )

    current_ts = now_epoch if now_epoch is not None else time.time()
    req_epoch = int(timestamp_str)
    if abs(current_ts - req_epoch) > max_skew_seconds:
        raise AiEngineError(
            "Internal request timestamp is expired or outside allowed clock-skew window.",
            status_code=401,
            code="EXPIRED_INTERNAL_TIMESTAMP",
        )

    body_sha256_hex = compute_body_sha256_hex(raw_body)
    canonical_string = build_canonical_signing_string(
        method=method,
        path=path,
        timestamp=timestamp_str,
        nonce=nonce_str,
        body_sha256_hex=body_sha256_hex,
    )

    # Constant-time signature comparison across configured active/rotation secrets BEFORE recording nonce
    signature_matched = False
    for secret in valid_secrets:
        expected_sig = compute_hmac_signature_hex(secret, canonical_string)
        if hmac.compare_digest(expected_sig, signature_str):
            signature_matched = True

    if not signature_matched:
        raise AiEngineError(
            "Invalid internal HMAC signature.",
            status_code=401,
            code="INVALID_INTERNAL_SIGNATURE",
        )

    nonce_ttl = float(max_skew_seconds * 2 + 5)
    recorded = await nonce_store.check_and_record(
        nonce_str,
        ttl_seconds=nonce_ttl,
        scope=scope,
        now=current_ts,
    )
    if not recorded:
        raise AiEngineError(
            "Replayed internal authentication nonce rejected.",
            status_code=401,
            code="REPLAYED_INTERNAL_NONCE",
        )

    return {
        "scope": scope,
        "timestamp": timestamp_str,
        "nonce": nonce_str,
    }
