from datetime import datetime, timezone
import uuid

from app.config.settings import Settings
from app.telephony.base import BaseTelephonyAdapter
from app.telephony.providers.exotel_stub import ExotelAdapterStub
from app.telephony.providers.plivo_stub import PlivoAdapterStub
from app.telephony.simulated_provider import SimulatedTelephonyProvider
from app.utils.exceptions import AiEngineError
from app.utils.internal_auth import ReplayNonceStore


class TelephonyAdapterRegistry:
    """
    Central provider registry enforcing strict fail-closed selection while
    LIVE_CALLING_ENABLED remains False.
    """

    def __init__(
        self,
        *,
        settings: Settings | None = None,
        nonce_store: ReplayNonceStore | None = None,
        engine_process_instance_id: str = "",
        engine_started_at: datetime | None = None,
    ) -> None:
        self._settings = settings or Settings(_env_file=None)
        self._engine_process_instance_id = (
            engine_process_instance_id or f"py_eng_{uuid.uuid4().hex[:16]}"
        )
        self._engine_started_at = engine_started_at or datetime.now(timezone.utc)
        self._nonce_store = nonce_store or ReplayNonceStore(
            max_entries=self._settings.internal_replay_nonce_max_entries
        )

        self._adapters: dict[str, BaseTelephonyAdapter] = {
            "simulated": SimulatedTelephonyProvider(
                settings=self._settings,
                nonce_store=self._nonce_store,
                engine_process_instance_id=self._engine_process_instance_id,
                engine_started_at=self._engine_started_at,
            ),
            "exotel": ExotelAdapterStub(
                engine_process_instance_id=self._engine_process_instance_id,
                engine_started_at=self._engine_started_at,
            ),
            "plivo": PlivoAdapterStub(
                engine_process_instance_id=self._engine_process_instance_id,
                engine_started_at=self._engine_started_at,
            ),
        }

    @property
    def engine_process_instance_id(self) -> str:
        return self._engine_process_instance_id

    @property
    def engine_started_at(self) -> datetime:
        return self._engine_started_at

    def supported_providers(self) -> list[str]:
        return list(self._adapters.keys())

    def get_adapter(self, provider: str) -> BaseTelephonyAdapter:
        key = str(provider or "").strip().lower()
        adapter = self._adapters.get(key)
        if adapter is None:
            raise AiEngineError(
                f"Unknown telephony provider '{provider}'.",
                status_code=404,
                code="UNKNOWN_TELEPHONY_PROVIDER",
            )
        return adapter

    def resolve_active_adapter(self, provider: str | None = None) -> BaseTelephonyAdapter:
        target = str(provider or self._settings.telephony_provider or "simulated").strip().lower()
        adapter = self.get_adapter(target)
        if target != "simulated" and not self._settings.live_calling_enabled:
            raise AiEngineError(
                f"Telephony provider '{target}' is disabled while LIVE_CALLING_ENABLED is false.",
                status_code=503,
                code="LIVE_CALLING_DISABLED",
                details={"provider": target},
            )
        return adapter
