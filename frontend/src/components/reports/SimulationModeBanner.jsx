import { ShieldAlert } from 'lucide-react';

export default function SimulationModeBanner({ isSimulatedOnly = true }) {
  if (isSimulatedOnly === false) {
    return null;
  }

  return (
    <div
      role="status"
      aria-label="Simulation Mode Notice"
      className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-sm text-amber-950"
    >
      <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
      <div className="space-y-0.5">
        <p className="font-semibold text-amber-900">
          Simulation Mode – These analytics are generated from simulated call execution. They do not
          represent live telephony performance.
        </p>
        <p className="text-xs text-amber-800">
          Compliance dry-run sessions are included in session totals for audit visibility and excluded
          from the connection-rate denominator. No real PSTN calls, audio recordings, CSAT scores, or
          provider billing metrics are represented here.
        </p>
      </div>
    </div>
  );
}
