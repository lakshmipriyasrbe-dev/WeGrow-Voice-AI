import AnalyticsSectionCard from './AnalyticsSectionCard';

const CALL_SLOTS = [
  'Total Calls by Day',
  'Connected vs Unanswered Calls',
  'Call Outcomes',
  'Average Call Duration',
];

export default function CallAnalyticsPanel({ callAnalytics, isLoading = false }) {
  const isAvailable = Boolean(callAnalytics?.available);

  return (
    <AnalyticsSectionCard
      title="Call Analytics"
      subtitle="Daily call volume, connection rates, outcomes, and average duration"
      available={isAvailable}
      requiredModule={callAnalytics?.requiredModule || 'Calling & Telephony'}
      isLoading={isLoading}
      emptyTitle="Call analytics will appear here once calling is active"
      emptyDescription="Daily volume, connected vs unanswered breakdown, outcomes, and average call duration require real call records from the Calling & Telephony module."
    >
      {isAvailable ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-slate-200 p-3 text-xs text-slate-700">
            <p className="font-medium text-slate-500">Average Call Duration</p>
            <p className="mt-1 text-lg font-semibold text-slate-900">
              {callAnalytics.avgDurationSec !== null ? `${callAnalytics.avgDurationSec}s` : '—'}
            </p>
          </div>
        </div>
      ) : null}

      {!isAvailable && !isLoading && (
        <div className="mt-4 grid grid-cols-2 gap-2">
          {CALL_SLOTS.map((slot) => (
            <div
              key={slot}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-500"
            >
              {slot}
            </div>
          ))}
        </div>
      )}
    </AnalyticsSectionCard>
  );
}
