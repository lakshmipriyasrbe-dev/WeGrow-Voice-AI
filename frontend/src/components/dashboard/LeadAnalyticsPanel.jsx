import AnalyticsSectionCard from './AnalyticsSectionCard';
import { getLeadStatusMeta, getSourceLabel } from '../../utils/formatters';

const LEAD_SLOTS = [
  'Lead Status Distribution',
  'Lead Source Distribution',
  'Course-wise Enquiries',
  'Admission Conversion Overview',
];

export default function LeadAnalyticsPanel({ leadAnalytics, isLoading = false }) {
  const isAvailable = Boolean(leadAnalytics?.available);
  const summary = leadAnalytics?.conversionSummary;
  const byStatus = leadAnalytics?.byStatus || [];
  const bySource = leadAnalytics?.bySource || [];
  const byCourse = leadAnalytics?.byCourse || [];
  const totalLeads = summary?.totalLeads ?? 0;

  return (
    <AnalyticsSectionCard
      title="Lead Analytics"
      subtitle="Student lead status, source channels, course demand, and conversions"
      available={isAvailable}
      requiredModule={leadAnalytics?.requiredModule || 'Lead Management'}
      isLoading={isLoading}
      emptyTitle="Lead analytics will appear here once leads are imported"
      emptyDescription="Status breakdown, CSV/website sources, course enquiries, and admission conversion metrics will connect automatically to the Lead Management module."
    >
      {isAvailable ? (
        totalLeads === 0 ? (
          <div className="flex min-h-36 flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
            <p className="text-sm font-medium text-slate-700">No leads recorded in this range</p>
            <p className="mt-1 text-xs text-slate-500">
              Import an Excel/CSV file or add a student lead to populate lead analytics.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-[11px] text-slate-500">Leads in Range</p>
                <p className="mt-0.5 text-lg font-semibold text-slate-900">{summary.totalLeads}</p>
              </div>
              <div className="rounded-lg bg-emerald-50/70 p-3">
                <p className="text-[11px] text-emerald-700">Interested</p>
                <p className="mt-0.5 text-lg font-semibold text-emerald-900">
                  {summary.interestedCount ?? 0}
                </p>
              </div>
              <div className="rounded-lg bg-indigo-50/70 p-3">
                <p className="text-[11px] text-indigo-700">Conversion Rate</p>
                <p className="mt-0.5 text-lg font-semibold text-indigo-900">
                  {summary.conversionRatePct ?? 0}%
                </p>
              </div>
              <div className="rounded-lg bg-rose-50/70 p-3">
                <p className="text-[11px] text-rose-700">Opted Out</p>
                <p className="mt-0.5 text-lg font-semibold text-rose-900">
                  {summary.optedOutCount ?? 0}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  By Status
                </h3>
                <ul className="mt-2 space-y-1.5 text-xs">
                  {byStatus.slice(0, 5).map((item) => (
                    <li key={item.status} className="flex items-center justify-between text-slate-700">
                      <span>{getLeadStatusMeta(item.status).label}</span>
                      <span className="font-semibold text-slate-900">{item.count}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  By Source
                </h3>
                <ul className="mt-2 space-y-1.5 text-xs">
                  {bySource.slice(0, 5).map((item) => (
                    <li key={item.source} className="flex items-center justify-between text-slate-700">
                      <span>{getSourceLabel(item.source)}</span>
                      <span className="font-semibold text-slate-900">{item.count}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Top Courses
                </h3>
                <ul className="mt-2 space-y-1.5 text-xs">
                  {byCourse.slice(0, 5).map((item) => (
                    <li key={item.course} className="flex items-center justify-between gap-2 text-slate-700">
                      <span className="truncate">{item.course}</span>
                      <span className="font-semibold text-slate-900">{item.count}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )
      ) : null}

      {!isAvailable && !isLoading && (
        <div className="mt-4 grid grid-cols-2 gap-2">
          {LEAD_SLOTS.map((slot) => (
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
