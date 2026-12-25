import AnalyticsSectionCard from './AnalyticsSectionCard';
import { formatInteger, formatPercent, formatReportDuration } from '../../services/reportService';

const CALL_SLOTS = [
  'Total Calls by Day',
  'Connected vs Unanswered Calls',
  'Call Outcomes',
  'Average Call Duration',
];

export default function CallAnalyticsPanel({ callAnalytics, isLoading = false }) {
  const isAvailable = Boolean(callAnalytics?.available);
  const isSimulatedOnly = Boolean(callAnalytics?.isSimulatedOnly);
  const callsByDay = callAnalytics?.callsByDay || [];
  const conn = callAnalytics?.connectionBreakdown || null;
  const outcomes = callAnalytics?.outcomes || [];
  const totalSessions = outcomes.reduce((sum, item) => sum + (Number(item?.count) || 0), 0);
  const maxDayCalls = Math.max(
    1,
    ...callsByDay.map((d) => (Number.isFinite(Number(d?.totalCalls)) ? Number(d.totalCalls) : 0))
  );

  return (
    <AnalyticsSectionCard
      title="Call Analytics"
      subtitle="Daily call volume, connection rates, outcomes, and average duration"
      available={isAvailable}
      requiredModule={callAnalytics?.requiredModule || 'Calling & Telephony'}
      badgeText={isAvailable && isSimulatedOnly ? 'Simulated Only' : ''}
      badgeVariant={isAvailable && isSimulatedOnly ? 'warning' : ''}
      isLoading={isLoading}
      emptyTitle="Call analytics will appear here once calling is active"
      emptyDescription="Daily volume, connected vs unanswered breakdown, outcomes, and average call duration require real call records from the Calling & Telephony module."
    >
      {isAvailable ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-500">
              {isSimulatedOnly
                ? 'Simulated execution data only (not live telephony).'
                : 'Call execution analytics summary'}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-slate-200 p-3 text-xs text-slate-700">
              <p className="font-medium text-slate-500">Average Call Duration</p>
              <p className="mt-1 text-lg font-semibold text-slate-900">
                {formatReportDuration(callAnalytics?.avgDurationSec)}
              </p>
              {callAnalytics?.durationSampleCount !== undefined && (
                <p className="mt-0.5 text-[11px] text-slate-500">
                  {formatInteger(callAnalytics.durationSampleCount)} valid sample(s)
                </p>
              )}
            </div>

            <div className="rounded-lg border border-slate-200 p-3 text-xs text-slate-700">
              <p className="font-medium text-slate-500">Connected vs Unanswered Calls</p>
              {conn ? (
                <>
                  <p className="mt-1 text-lg font-semibold text-slate-900">
                    {formatPercent(conn.connectionRatePct ?? 0)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    {formatInteger(conn.connected ?? 0)} connected •{' '}
                    {formatInteger(conn.unansweredOrFailed ?? 0)} unanswered/failed
                  </p>
                </>
              ) : (
                <p className="mt-1 text-sm text-slate-500">N/A</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Total Calls by Day
              </h3>
              {callsByDay.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">No calls recorded in this range.</p>
              ) : (
                <ul className="mt-2 space-y-1.5 text-xs">
                  {callsByDay.slice(-7).map((day) => {
                    const widthPct = Math.round(((day.totalCalls || 0) / maxDayCalls) * 100);
                    return (
                      <li key={day.dateKey} className="space-y-0.5">
                        <div className="flex justify-between text-slate-700">
                          <span>{day.dateKey}</span>
                          <span className="font-semibold text-slate-900">
                            {formatInteger(day.totalCalls)} ({formatInteger(day.connectedCalls)} conn.)
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                          <div
                            className="h-full rounded-full bg-indigo-500"
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Call Outcomes
              </h3>
              {outcomes.length === 0 ? (
                <p className="mt-2 text-xs text-slate-500">No outcome records in this range.</p>
              ) : (
                <ul className="mt-2 space-y-1.5 text-xs">
                  {outcomes.map((item) => {
                    const count = item.count || 0;
                    const pct = totalSessions > 0 ? ((count / totalSessions) * 100).toFixed(0) : 0;
                    return (
                      <li key={item.key || item.label} className="flex items-center justify-between text-slate-700">
                        <span>{item.label}</span>
                        <span className="font-semibold text-slate-900">
                          {formatInteger(count)} ({pct}%)
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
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
