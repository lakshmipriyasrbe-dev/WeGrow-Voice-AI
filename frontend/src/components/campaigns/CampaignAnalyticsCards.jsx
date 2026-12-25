import { PhoneOff, ShieldAlert, ShieldCheck, Users } from 'lucide-react';
import StatusBadge from '../StatusBadge';
import { getCampaignStatusMeta } from '../../utils/formatters';

export default function CampaignAnalyticsCards({
  analytics,
  isAdmin = false,
  isLoading = false,
}) {
  if (isLoading) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {Array.from({ length: 5 }).map((_, idx) => (
          <div key={idx} className="h-24 animate-pulse rounded-xl border border-slate-200 bg-white" />
        ))}
      </div>
    );
  }

  const totalSelected = analytics?.totalSelectedLeads ?? 0;
  const eligible = analytics?.eligibleLeads ?? 0;
  const excluded = analytics?.excludedLeads ?? 0;
  const assignedStaffCount = analytics?.assignedStaffCount ?? 0;
  const statusMeta = getCampaignStatusMeta(analytics?.status);

  const exclusions = analytics?.exclusionBreakdown || {};
  const consent = analytics?.consentBreakdown || {};

  return (
    <div className="space-y-4">
      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <p className="text-xs font-medium text-slate-500">Total Selected Leads</p>
          <p className="mt-1.5 text-2xl font-semibold text-slate-900">{totalSelected}</p>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-xs">
          <p className="text-xs font-medium text-emerald-800">Structurally Eligible</p>
          <p className="mt-1.5 text-2xl font-semibold text-emerald-900">{eligible}</p>
        </div>

        <div className="rounded-xl border border-rose-200 bg-rose-50/40 p-4 shadow-xs">
          <p className="text-xs font-medium text-rose-800">Excluded Leads</p>
          <p className="mt-1.5 text-2xl font-semibold text-rose-900">{excluded}</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-slate-500">Assigned Staff</p>
            <Users className="h-4 w-4 text-indigo-600" />
          </div>
          <p className="mt-1.5 text-2xl font-semibold text-slate-900">{assignedStaffCount}</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <p className="text-xs font-medium text-slate-500">Campaign Status</p>
          <div className="mt-2">
            <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
          </div>
        </div>
      </div>

      {/* Consent Breakdown, Exclusion Reasons & Future Calling Placeholder */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-indigo-600" />
              <h3 className="text-sm font-semibold text-slate-900">
                Consent Readiness &amp; Exclusion Breakdown
              </h3>
            </div>
            {isAdmin && (
              <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold text-indigo-700">
                Verified Calling Consent: {analytics?.authorizedForFutureCallingCount ?? 0}
              </span>
            )}
          </div>

          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
            <ShieldAlert className="mr-1.5 inline h-3.5 w-3.5 text-amber-700" />
            Campaign eligibility does not authorize phone calling. Leads with{' '}
            <span className="font-mono font-semibold">unknown</span> consent cannot be dialed until
            calling consent and regulatory rules are independently verified.
          </div>

          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg bg-slate-50 p-2.5">
              <p className="text-[11px] text-slate-500">Unknown Consent</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-900">{consent.unknown ?? 0}</p>
            </div>
            <div className="rounded-lg bg-emerald-50/60 p-2.5">
              <p className="text-[11px] text-emerald-700">Granted (With Evidence)</p>
              <p className="mt-0.5 text-lg font-semibold text-emerald-900">
                {consent.grantedWithEvidence ?? 0}
              </p>
            </div>
            <div className="rounded-lg bg-amber-50/60 p-2.5">
              <p className="text-[11px] text-amber-800">Granted (Missing Evidence)</p>
              <p className="mt-0.5 text-lg font-semibold text-amber-900">
                {consent.grantedMissingEvidence ?? 0}
              </p>
            </div>
            <div className="rounded-lg bg-rose-50/60 p-2.5">
              <p className="text-[11px] text-rose-700">Opted Out / DNC</p>
              <p className="mt-0.5 text-lg font-semibold text-rose-900">{consent.optedOut ?? 0}</p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap gap-3 border-t border-slate-100 pt-2.5 text-xs text-slate-600">
            <span>
              Do-Not-Call: <strong className="text-slate-900">{exclusions.doNotCall ?? 0}</strong>
            </span>
            <span>
              Opted Out: <strong className="text-slate-900">{exclusions.optedOut ?? 0}</strong>
            </span>
            <span>
              Invalid: <strong className="text-slate-900">{exclusions.invalid ?? 0}</strong>
            </span>
            <span>
              Converted: <strong className="text-slate-900">{exclusions.converted ?? 0}</strong>
            </span>
          </div>
        </section>

        {/* Call Execution Metrics */}
        <section className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/60 p-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <PhoneOff className="h-4 w-4 text-slate-500" />
                <h3 className="text-sm font-semibold text-slate-900">Call Execution Metrics</h3>
              </div>
              {analytics?.callMetrics?.available ? (
                <StatusBadge variant="warning">
                  {analytics?.callMetrics?.isSimulatedOnly ? 'Simulated' : 'Live'}
                </StatusBadge>
              ) : (
                <StatusBadge variant="neutral">Upcoming</StatusBadge>
              )}
            </div>
            <p className="mt-2 text-xs text-slate-600">
              {analytics?.callMetrics?.available
                ? 'Aggregated simulated execution sessions vs CallQueue completion progress.'
                : 'Live call attempts, connected rate, and queue progress will populate once the Calling & Telephony module is implemented.'}
            </p>
          </div>

          <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
            <div className="rounded-lg border border-slate-200 bg-white p-2">
              <dt className="text-[11px] text-slate-500">Total Calls</dt>
              <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                {analytics?.callMetrics?.available ? analytics.callMetrics.totalCalls ?? 0 : '—'}
              </dd>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white p-2">
              <dt className="text-[11px] text-slate-500">Completed</dt>
              <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                {analytics?.callMetrics?.available ? analytics.callMetrics.completedCalls ?? 0 : '—'}
              </dd>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white p-2">
              <dt className="text-[11px] text-slate-500">Remaining</dt>
              <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                {analytics?.callMetrics?.available ? analytics.callMetrics.remainingCalls ?? 0 : '—'}
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  );
}
