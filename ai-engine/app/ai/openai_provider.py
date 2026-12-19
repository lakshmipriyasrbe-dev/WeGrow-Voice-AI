import asyncio
import random
import time
from collections.abc import Awaitable, Callable
from typing import Any

import httpx2
import openai
from openai import (
    APIConnectionError,
    APIResponseValidationError,
    APIStatusError,
    APITimeoutError,
    AsyncOpenAI,
    OpenAIError,
)
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.ai.llm_provider import BaseLLMProvider, LLMGenerationRequest, LLMGenerationResult, MockLLMProvider
from app.config.settings import Settings
from app.schemas.conversation import StructuredProviderTurnPayload
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.openai_provider")

PLACEHOLDER_OPENAI_KEYS: tuple[str, ...] = (
    "",
    "your_openai_api_key_here",
    "change_me",
)

NON_RETRYABLE_STATUS_CODES: frozenset[int] = frozenset({400, 401, 403, 404, 422})
RETRYABLE_STATUS_CODES: frozenset[int] = frozenset({408, 429, 500, 502, 503, 504})


KNOWN_NON_COMPLETED_STATUSES: frozenset[str] = frozenset(
    {"failed", "cancelled", "queued", "in_progress"}
)


def _enforce_strict_json_schema(node: Any) -> Any:
    """
    Recursively transforms a public Pydantic JSON schema dict into an OpenAI Strict
    JSON Schema compliant structure without relying on private SDK internals:
    - Keeps $defs/$ref intact without sibling keywords next to $ref
    - Sets additionalProperties=False on every object definition
    - Lists every property key in required
    - Removes Pydantic 'default' keys so nullable/defaulted fields remain strictly required
    """
    if isinstance(node, list):
        return [_enforce_strict_json_schema(item) for item in node]
    if not isinstance(node, dict):
        return node

    # If a node contains $ref cleanly without properties, strip disallowed sibling keys like 'default'.
    if "$ref" in node and len(node) > 1:
        cleaned = {"$ref": node["$ref"]}
        return cleaned

    transformed: dict[str, Any] = {}
    for key, value in node.items():
        if key == "default":
            continue
        transformed[key] = _enforce_strict_json_schema(value)

    if transformed.get("type") == "object" or "properties" in transformed:
        props = transformed.get("properties")
        if isinstance(props, dict):
            transformed["required"] = list(props.keys())
        transformed["additionalProperties"] = False

    return transformed


def build_strict_turn_json_schema() -> dict[str, Any]:
    """
    Derive strict OpenAI JSON Schema using Pydantic's public model_json_schema() API
    rather than private OpenAI SDK helpers, enforcing additionalProperties=False and
    all-fields-required recursively for StructuredProviderTurnPayload.
    """
    raw_schema = StructuredProviderTurnPayload.model_json_schema()
    return _enforce_strict_json_schema(raw_schema)


def _parse_retry_after_seconds(headers: Any) -> float | None:
    if headers is None:
        return None
    raw_val = None
    try:
        raw_val = headers.get("retry-after") or headers.get("Retry-After")
    except Exception:
        return None
    if raw_val is None:
        return None
    try:
        parsed = float(str(raw_val).strip())
        if parsed >= 0:
            return parsed
    except (TypeError, ValueError):
        return None
    return None


def _classify_status_code(status_code: int | None) -> tuple[bool, str]:
    if status_code in (401, 403):
        return False, "provider:auth_error"
    if status_code in (400, 404, 422):
        return False, "provider:bad_request"
    if status_code == 408:
        return True, "provider:timeout"
    if status_code == 429:
        return True, "provider:rate_limited"
    if status_code in (500, 502, 503, 504):
        return True, "provider:server_error"
    return False, "provider:status_error"


class OpenAIProviderConfig(BaseModel):
    """
    Disabled-by-default OpenAI provider configuration.
    When enabled=False, no API credentials or SDK initialization are permitted.
    When enabled=True (separately approved tests only), LLM_ENABLED and a real key are required.
    """

    model_config = ConfigDict(extra="forbid")

    enabled: bool = False
    llm_enabled: bool = False
    manual_test_enabled: bool = False
    api_key: str = Field(default="", repr=False)
    model: str = Field(default="gpt-5.4-mini", min_length=1, max_length=120)
    base_url: str | None = None
    connect_timeout_seconds: float = Field(default=5.0, ge=0.5, le=30.0)
    request_timeout_seconds: float = Field(default=20.0, ge=1.0, le=120.0)
    max_retries: int = Field(default=2, ge=0, le=5)
    retry_base_delay_seconds: float = Field(default=0.5, ge=0.0, le=10.0)
    retry_max_delay_seconds: float = Field(default=8.0, ge=0.1, le=30.0)
    max_output_tokens: int = Field(default=350, ge=64, le=2048)

    @model_validator(mode="after")
    def validate_enabled_requirements(self) -> "OpenAIProviderConfig":
        cleaned_model = self.model.strip()
        if not cleaned_model:
            raise ValueError("OPENAI_MODEL must not be empty.")
        self.model = cleaned_model

        if not self.enabled:
            return self

        if not self.llm_enabled:
            raise ValueError(
                "LLM_ENABLED must also be explicitly True when OpenAIProvider is enabled."
            )

        cleaned_key = str(self.api_key or "").strip()
        if cleaned_key in PLACEHOLDER_OPENAI_KEYS or len(cleaned_key) < 10:
            raise ValueError(
                "A valid non-placeholder OPENAI_API_KEY is required when OpenAIProvider is enabled."
            )
        return self

    @classmethod
    def from_settings(cls, settings: Settings) -> "OpenAIProviderConfig":
        return cls(
            enabled=settings.openai_enabled,
            llm_enabled=settings.llm_enabled,
            manual_test_enabled=settings.run_openai_manual_test,
            api_key=settings.openai_api_key,
            model=settings.openai_model,
            base_url=settings.openai_base_url,
            connect_timeout_seconds=settings.openai_connect_timeout_seconds,
            request_timeout_seconds=settings.openai_request_timeout_seconds,
            max_retries=settings.openai_max_retries,
            retry_base_delay_seconds=settings.openai_retry_base_delay_seconds,
            max_output_tokens=settings.openai_max_output_tokens,
        )


class OpenAIProvider(BaseLLMProvider):
    """
    Production-structured, disabled-by-default OpenAI implementation of BaseLLMProvider.
    Uses Strict JSON Schema Structured Outputs and fail-closed error redaction.
    """

    def __init__(
        self,
        *,
        config: OpenAIProviderConfig | None = None,
        http_client: httpx2.AsyncClient | None = None,
        sleep_func: Callable[[float], Awaitable[None]] | None = None,
    ) -> None:
        self._config = config or OpenAIProviderConfig()
        self._sleep = sleep_func or asyncio.sleep
        self._strict_schema = build_strict_turn_json_schema()
        self._client: AsyncOpenAI | None = None

        if self._config.enabled:
            timeout = httpx2.Timeout(
                self._config.request_timeout_seconds,
                connect=self._config.connect_timeout_seconds,
            )
            kwargs: dict[str, Any] = {
                "api_key": self._config.api_key,
                "timeout": timeout,
                "max_retries": 0,  # Retry policy managed explicitly below with sanitized logging
            }
            if self._config.base_url:
                kwargs["base_url"] = self._config.base_url
            if http_client is not None:
                kwargs["http_client"] = http_client
            self._client = AsyncOpenAI(**kwargs)

    @classmethod
    def from_settings(cls, settings: Settings) -> "OpenAIProvider":
        return cls(config=OpenAIProviderConfig.from_settings(settings))

    @property
    def provider_name(self) -> str:
        return "openai"

    @property
    def model_name(self) -> str:
        return self._config.model

    @property
    def is_enabled(self) -> bool:
        return self._config.enabled and self._config.llm_enabled and self._client is not None

    async def generate_structured_turn(
        self, request: LLMGenerationRequest
    ) -> LLMGenerationResult:
        if not self.is_enabled or self._client is None:
            return LLMGenerationResult(
                raw_text="",
                input_tokens=None,
                cached_input_tokens=None,
                output_tokens=None,
                total_tokens=None,
                usage_available=False,
                latency_ms=0.0,
                provider=self.provider_name,
                model=self._config.model,
                error_flag="provider:openai_disabled",
            )

        started = time.perf_counter()
        max_attempts = self._config.max_retries + 1
        last_error_flag = "provider:unknown_error"

        for attempt in range(max_attempts):
            try:
                response = await self._client.responses.create(
                    model=self._config.model,
                    instructions=request.static_system_prefix,
                    input=request.dynamic_session_suffix,
                    max_output_tokens=min(
                        request.max_output_tokens, self._config.max_output_tokens
                    ),
                    store=False,
                    text={
                        "format": {
                            "type": "json_schema",
                            "name": "wegrow_conversation_turn",
                            "strict": True,
                            "schema": self._strict_schema,
                        }
                    },
                )
                latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
                return self._extract_generation_result(response=response, latency_ms=latency_ms)

            except APITimeoutError as exc:
                retryable, error_flag = True, "provider:timeout"
                status_code = None
                retry_after = None
                exc_name = type(exc).__name__
            except APIConnectionError as exc:
                retryable, error_flag = True, "provider:connection_error"
                status_code = None
                retry_after = None
                exc_name = type(exc).__name__
            except APIStatusError as exc:
                status_code = getattr(exc, "status_code", None)
                retryable, error_flag = _classify_status_code(status_code)
                resp = getattr(exc, "response", None)
                retry_after = _parse_retry_after_seconds(getattr(resp, "headers", None))
                exc_name = type(exc).__name__
            except APIResponseValidationError as exc:
                retryable, error_flag = False, "provider:invalid_response_format"
                status_code = None
                retry_after = None
                exc_name = type(exc).__name__
            except OpenAIError as exc:
                retryable, error_flag = False, "provider:sdk_error"
                status_code = None
                retry_after = None
                exc_name = type(exc).__name__
            except Exception as exc:
                retryable, error_flag = False, "provider:unexpected_error"
                status_code = None
                retry_after = None
                exc_name = type(exc).__name__

            last_error_flag = error_flag
            delay_seconds: float | None = None
            will_retry = retryable and attempt < self._config.max_retries

            if will_retry:
                if retry_after is not None:
                    delay_seconds = min(retry_after, self._config.retry_max_delay_seconds)
                else:
                    exp = self._config.retry_base_delay_seconds * (2**attempt)
                    jitter = random.uniform(0.0, self._config.retry_base_delay_seconds * 0.25)
                    delay_seconds = min(exp + jitter, self._config.retry_max_delay_seconds)

            logger.warning(
                "OpenAI provider call failed",
                extra={
                    "correlation_id": request.call_session_id,
                    "details": {
                        "callSessionId": request.call_session_id,
                        "turnId": request.turn_id,
                        "provider": self.provider_name,
                        "model": self._config.model,
                        "errorClass": exc_name,
                        "statusCode": status_code,
                        "errorFlag": error_flag,
                        "attempt": attempt + 1,
                        "maxAttempts": max_attempts,
                        "willRetry": will_retry,
                        "retryDelaySeconds": round(delay_seconds, 3)
                        if delay_seconds is not None
                        else None,
                    },
                },
            )

            if will_retry and delay_seconds is not None:
                await self._sleep(delay_seconds)
                continue
            break

        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        return LLMGenerationResult(
            raw_text="",
            input_tokens=None,
            cached_input_tokens=None,
            output_tokens=None,
            total_tokens=None,
            usage_available=False,
            latency_ms=latency_ms,
            provider=self.provider_name,
            model=self._config.model,
            error_flag=last_error_flag,
        )

    def _extract_generation_result(
        self, *, response: Any, latency_ms: float
    ) -> LLMGenerationResult:
        usage = getattr(response, "usage", None)
        if usage is not None:
            input_tokens = getattr(usage, "input_tokens", None)
            output_tokens = getattr(usage, "output_tokens", None)
            total_tokens = getattr(usage, "total_tokens", None)
            details = getattr(usage, "input_tokens_details", None)
            cached_tokens = (
                getattr(details, "cached_tokens", None) if details is not None else None
            )
            usage_available = (
                input_tokens is not None
                or output_tokens is not None
                or total_tokens is not None
            )
        else:
            input_tokens = None
            cached_tokens = None
            output_tokens = None
            total_tokens = None
            usage_available = False

        # Detect model refusals first across output content blocks.
        output_items = getattr(response, "output", None) or []
        collected_text_parts: list[str] = []
        for item in output_items:
            contents = getattr(item, "content", None) or []
            for block in contents:
                block_type = getattr(block, "type", None)
                if block_type == "refusal" or getattr(block, "refusal", None):
                    return LLMGenerationResult(
                        raw_text="",
                        input_tokens=input_tokens,
                        cached_input_tokens=cached_tokens,
                        output_tokens=output_tokens,
                        total_tokens=total_tokens,
                        usage_available=usage_available,
                        latency_ms=latency_ms,
                        provider=self.provider_name,
                        model=self._config.model,
                        error_flag="provider:model_refusal",
                    )
                text_val = getattr(block, "text", None)
                if isinstance(text_val, str) and text_val:
                    collected_text_parts.append(text_val)

        status_val = getattr(response, "status", None)
        if status_val == "incomplete":
            return LLMGenerationResult(
                raw_text="",
                input_tokens=input_tokens,
                cached_input_tokens=cached_tokens,
                output_tokens=output_tokens,
                total_tokens=total_tokens,
                usage_available=usage_available,
                latency_ms=latency_ms,
                provider=self.provider_name,
                model=self._config.model,
                error_flag="provider:incomplete_output",
            )
        if status_val in KNOWN_NON_COMPLETED_STATUSES:
            return LLMGenerationResult(
                raw_text="",
                input_tokens=input_tokens,
                cached_input_tokens=cached_tokens,
                output_tokens=output_tokens,
                total_tokens=total_tokens,
                usage_available=usage_available,
                latency_ms=latency_ms,
                provider=self.provider_name,
                model=self._config.model,
                error_flag=f"provider:status_{status_val}",
            )
        if not isinstance(status_val, str) or not status_val.strip():
            return LLMGenerationResult(
                raw_text="",
                input_tokens=input_tokens,
                cached_input_tokens=cached_tokens,
                output_tokens=output_tokens,
                total_tokens=total_tokens,
                usage_available=usage_available,
                latency_ms=latency_ms,
                provider=self.provider_name,
                model=self._config.model,
                error_flag="provider:missing_status",
            )
        if status_val != "completed":
            return LLMGenerationResult(
                raw_text="",
                input_tokens=input_tokens,
                cached_input_tokens=cached_tokens,
                output_tokens=output_tokens,
                total_tokens=total_tokens,
                usage_available=usage_available,
                latency_ms=latency_ms,
                provider=self.provider_name,
                model=self._config.model,
                error_flag="provider:unexpected_status",
            )

        raw_text = getattr(response, "output_text", None)
        if not isinstance(raw_text, str) or not raw_text.strip():
            raw_text = "".join(collected_text_parts)

        if not isinstance(raw_text, str) or not raw_text.strip():
            return LLMGenerationResult(
                raw_text="",
                input_tokens=input_tokens,
                cached_input_tokens=cached_tokens,
                output_tokens=output_tokens,
                total_tokens=total_tokens,
                usage_available=usage_available,
                latency_ms=latency_ms,
                provider=self.provider_name,
                model=self._config.model,
                error_flag="provider:empty_output",
            )

        return LLMGenerationResult(
            raw_text=raw_text.strip(),
            input_tokens=input_tokens,
            cached_input_tokens=cached_tokens,
            output_tokens=output_tokens,
            total_tokens=total_tokens,
            usage_available=usage_available,
            latency_ms=latency_ms,
            provider=self.provider_name,
            model=self._config.model,
            error_flag=None,
        )


def select_conversation_provider(settings: Settings) -> BaseLLMProvider:
    """
    Fail-closed provider selector: never selects OpenAIProvider unless both
    LLM_ENABLED and OPENAI_ENABLED are explicitly active.
    """
    if settings.llm_enabled and settings.openai_enabled:
        return OpenAIProvider.from_settings(settings)
    return MockLLMProvider()
