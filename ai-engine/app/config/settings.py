from functools import lru_cache
from typing import Literal, Tuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


SUPPORTED_LANGUAGES: Tuple[str, ...] = ("ta", "en", "ta-en")
ALLOWED_APP_ENVS: Tuple[str, ...] = ("unconfigured", "development", "test", "staging", "production")
PERMITTED_SIMULATION_ENVS: Tuple[str, ...] = ("development", "test")
MIN_INTERNAL_SECRET_LENGTH = 32
PLACEHOLDER_INTERNAL_SECRET = "change_this_to_a_shared_internal_secret"
PLACEHOLDER_EXACT_VALUES: Tuple[str, ...] = (
    PLACEHOLDER_INTERNAL_SECRET,
    "replace_with_a_strong_shared_secret",
    "your_internal_service_secret_here",
)
PLACEHOLDER_PREFIXES: Tuple[str, ...] = (
    "change_me",
    "change-me",
    "changeme",
    "change_this",
    "change-this",
    "changethis",
    "replace_me",
    "replace-me",
    "replaceme",
    "replace_this",
    "replace-this",
    "replace_with",
    "replace-with",
    "placeholder_",
    "placeholder-",
    "your_secret",
    "your-secret",
    "your_internal",
    "example_secret",
    "example-secret",
    "dummy_secret",
    "dummy-secret",
    "todo_",
    "todo-",
)


def is_valid_shared_secret(raw: str | None) -> str:
    cleaned = str(raw or "").strip()
    if len(cleaned) < MIN_INTERNAL_SECRET_LENGTH:
        return ""
    lower = cleaned.lower()
    if lower in PLACEHOLDER_EXACT_VALUES:
        return ""
    if any(lower.startswith(prefix) for prefix in PLACEHOLDER_PREFIXES):
        return ""
    if len(set(cleaned)) < 6:
        return ""
    return cleaned


class Settings(BaseSettings):
    """Strict Step 3 FastAPI configuration enforcing local simulation and safety locks."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    service_name: str = "wegrow-voice-ai-engine"
    service_version: str = "0.1.0-step3"

    app_env: Literal["unconfigured", "development", "test", "staging", "production"] = Field(
        default="unconfigured", alias="APP_ENV"
    )
    port: int = Field(default=8000, ge=1, le=65535, alias="PORT")
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = Field(
        default="INFO", alias="LOG_LEVEL"
    )

    # Internal Node.js <-> FastAPI HMAC-SHA256 authentication configuration
    internal_service_secret: str = Field(default="", alias="INTERNAL_SERVICE_SECRET")
    internal_service_previous_secret: str = Field(
        default="", alias="INTERNAL_SERVICE_PREVIOUS_SECRET"
    )
    internal_auth_max_skew_seconds: int = Field(
        default=60, ge=5, le=300, alias="INTERNAL_AUTH_MAX_SKEW_SECONDS"
    )
    internal_replay_nonce_max_entries: int = Field(
        default=50000, ge=100, le=500000, alias="INTERNAL_REPLAY_NONCE_MAX_ENTRIES"
    )
    node_callback_url: str = Field(
        default="http://localhost:5000/api/internal/call-events", alias="NODE_CALLBACK_URL"
    )
    node_callback_timeout_seconds: float = Field(
        default=5.0, ge=0.5, le=30.0, alias="NODE_CALLBACK_TIMEOUT_SECONDS"
    )
    node_callback_max_attempts: int = Field(
        default=4, ge=1, le=6, alias="NODE_CALLBACK_MAX_ATTEMPTS"
    )

    # Module 7 Stage 1B Telephony Webhook & Timeout Configuration
    telephony_webhook_secret: str = Field(
        default="", alias="TELEPHONY_WEBHOOK_SECRET", repr=False
    )
    telephony_webhook_previous_secret: str = Field(
        default="", alias="TELEPHONY_WEBHOOK_PREVIOUS_SECRET", repr=False
    )
    telephony_webhook_max_skew_seconds: int = Field(
        default=60, ge=5, le=300, alias="TELEPHONY_WEBHOOK_MAX_SKEW_SECONDS"
    )
    telephony_connect_timeout_seconds: float = Field(
        default=5.0, ge=0.5, le=30.0, alias="TELEPHONY_CONNECT_TIMEOUT_SECONDS"
    )

    # Step 3 Safety Locks: these capabilities MUST remain disabled until later approved steps.
    telephony_provider: Literal["simulated"] = Field(
        default="simulated", alias="TELEPHONY_PROVIDER"
    )
    live_calling_enabled: bool = Field(default=False, alias="LIVE_CALLING_ENABLED")
    recording_enabled: bool = Field(default=False, alias="RECORDING_ENABLED")
    stt_enabled: bool = Field(default=False, alias="STT_ENABLED")
    tts_enabled: bool = Field(default=False, alias="TTS_ENABLED")
    llm_enabled: bool = Field(default=False, alias="LLM_ENABLED")
    openai_enabled: bool = Field(default=False, alias="OPENAI_ENABLED")
    sarvam_enabled: bool = Field(default=False, alias="SARVAM_ENABLED")
    direct_db_access_enabled: bool = Field(default=False, alias="DIRECT_DB_ACCESS_ENABLED")
    run_openai_manual_test: bool = Field(default=False, alias="RUN_OPENAI_MANUAL_TEST")

    # Step 5A / 5B Configurable Model, Timeouts & Retry Parameters (Offline-Safe Defaults)
    openai_api_key: str = Field(default="", alias="OPENAI_API_KEY", repr=False)
    openai_model: str = Field(default="gpt-5.4-mini", alias="OPENAI_MODEL")
    openai_base_url: str | None = Field(default=None, alias="OPENAI_BASE_URL")
    openai_connect_timeout_seconds: float = Field(
        default=5.0, ge=0.5, le=30.0, alias="OPENAI_CONNECT_TIMEOUT_SECONDS"
    )
    openai_request_timeout_seconds: float = Field(
        default=20.0, ge=1.0, le=120.0, alias="OPENAI_REQUEST_TIMEOUT_SECONDS"
    )
    openai_max_retries: int = Field(default=2, ge=0, le=5, alias="OPENAI_MAX_RETRIES")
    openai_retry_base_delay_seconds: float = Field(
        default=0.5, ge=0.0, le=10.0, alias="OPENAI_RETRY_BASE_DELAY_SECONDS"
    )
    openai_max_output_tokens: int = Field(
        default=350, ge=64, le=2048, alias="OPENAI_MAX_OUTPUT_TOKENS"
    )
    conversation_max_retrieval_chunks: int = Field(
        default=4, ge=1, le=8, alias="CONVERSATION_MAX_RETRIEVAL_CHUNKS"
    )
    conversation_max_kb_tokens: int = Field(
        default=1500, ge=200, le=6000, alias="CONVERSATION_MAX_KB_TOKENS"
    )
    conversation_max_history_turns: int = Field(
        default=10, ge=1, le=20, alias="CONVERSATION_MAX_HISTORY_TURNS"
    )
    conversation_max_turns_per_session: int = Field(
        default=20, ge=1, le=50, alias="CONVERSATION_MAX_TURNS_PER_SESSION"
    )
    speech_turn_timeout_seconds: float = Field(
        default=15.0, ge=0.05, le=60.0, alias="SPEECH_TURN_TIMEOUT_SECONDS"
    )
    speech_internal_max_json_bytes: int = Field(
        default=2 * 1024 * 1024, ge=4096, le=4 * 1024 * 1024, alias="SPEECH_INTERNAL_MAX_JSON_BYTES"
    )

    # Default False (fail closed): simulation endpoints are only permitted when APP_ENV
    # is explicitly a local-development environment AND requested from loopback.
    simulation_endpoints_enabled: bool = Field(
        default=False, alias="SIMULATION_ENDPOINTS_ENABLED"
    )

    default_calling_timezone: str = Field(
        default="Asia/Kolkata", alias="DEFAULT_CALLING_TIMEZONE"
    )
    default_calling_start_hour: int = Field(
        default=9, ge=0, le=23, alias="DEFAULT_CALLING_START_HOUR"
    )
    default_calling_end_hour: int = Field(
        default=21, ge=1, le=24, alias="DEFAULT_CALLING_END_HOUR"
    )

    @field_validator("default_calling_timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        cleaned = value.strip()
        try:
            ZoneInfo(cleaned)
        except (ZoneInfoNotFoundError, Exception) as exc:
            raise ValueError(f"Invalid IANA timezone '{value}'.") from exc
        return cleaned

    @field_validator(
        "live_calling_enabled",
        "recording_enabled",
        "stt_enabled",
        "tts_enabled",
        "llm_enabled",
        "openai_enabled",
        "sarvam_enabled",
        "direct_db_access_enabled",
        "run_openai_manual_test",
    )
    @classmethod
    def enforce_step3_safety_locks(cls, value: bool, info) -> bool:
        if value is True:
            raise ValueError(
                f"Safety lock violation: '{info.field_name}' must remain False in Module 6 Step 5B."
            )
        return False

    @model_validator(mode="after")
    def validate_calling_hours_and_env(self) -> "Settings":
        if self.default_calling_end_hour <= self.default_calling_start_hour:
            raise ValueError("DEFAULT_CALLING_END_HOUR must be greater than DEFAULT_CALLING_START_HOUR.")
        return self

    def is_simulation_endpoints_active(self) -> bool:
        return (
            self.app_env in PERMITTED_SIMULATION_ENVS
            and self.simulation_endpoints_enabled is True
            and self.telephony_provider == "simulated"
        )

    def get_valid_internal_secrets(self) -> list[str]:
        """Returns configured valid non-placeholder secrets (>= 32 chars) for HMAC verification."""
        candidates = [self.internal_service_secret, self.internal_service_previous_secret]
        valid: list[str] = []
        for raw in candidates:
            cleaned = is_valid_shared_secret(raw)
            if cleaned and cleaned not in valid:
                valid.append(cleaned)
        return valid

    def is_internal_hmac_configured(self) -> bool:
        return bool(is_valid_shared_secret(self.internal_service_secret))

    def get_valid_telephony_webhook_secrets(self) -> list[str]:
        """Returns configured valid non-placeholder webhook secrets (current + previous)."""
        candidates = [
            self.telephony_webhook_secret,
            self.telephony_webhook_previous_secret,
        ]
        valid: list[str] = []
        for raw in candidates:
            cleaned = is_valid_shared_secret(raw)
            if cleaned and cleaned not in valid:
                valid.append(cleaned)
        return valid

    def simulation_config_summary(self) -> dict[str, object]:
        return {
            "configuredEnabled": bool(self.simulation_endpoints_enabled),
            "active": self.is_simulation_endpoints_active(),
            "environment": self.app_env,
            "permittedEnvironments": list(PERMITTED_SIMULATION_ENVS),
            "loopbackOnly": True,
        }

    def feature_flags_summary(self) -> dict[str, bool | str]:
        return {
            "telephonyMode": self.telephony_provider,
            "simulationEndpointsEnabled": self.simulation_endpoints_enabled,
            "simulationEndpointsActive": self.is_simulation_endpoints_active(),
            "liveCallingEnabled": self.live_calling_enabled,
            "recordingEnabled": self.recording_enabled,
            "sttEnabled": self.stt_enabled,
            "ttsEnabled": self.tts_enabled,
            "llmEnabled": self.llm_enabled,
            "openaiEnabled": self.openai_enabled,
            "sarvamEnabled": self.sarvam_enabled,
            "directDbAccessEnabled": self.direct_db_access_enabled,
            "runOpenaiManualTest": self.run_openai_manual_test,
        }


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()

