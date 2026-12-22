from app.telephony.simulated_provider import SimulatedTelephonyProvider

# Backward-compatible Step 3 import alias while Module 7 uses SimulatedTelephonyProvider.
SimulatedTelephonyAdapter = SimulatedTelephonyProvider

__all__ = ["SimulatedTelephonyAdapter", "SimulatedTelephonyProvider"]
