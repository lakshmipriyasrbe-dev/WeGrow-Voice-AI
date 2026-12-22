from typing import Any

from app.telephony.providers.exotel_stub import DisabledLiveProviderStub


class PlivoAdapterStub(DisabledLiveProviderStub):
    """Fail-closed placeholder adapter for future Plivo telephony integration."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(provider="plivo", **kwargs)
