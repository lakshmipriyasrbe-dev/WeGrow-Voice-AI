import { Link } from 'react-router-dom';
import StatusBadge from '../StatusBadge';
import { getCampaignLanguageLabel, getCampaignStatusMeta } from '../../utils/formatters';

export default function CampaignOverviewTable({ campaignOverview, isLoading = false }) {
  const isAvailable = Boolean(campaignOverview?.available);
  const items = campaignOverview?.items || [];
  const summary = campaignOverview?.summary || null;

  return (
    <section className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Campaign Overview</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Campaign status summary, selected leads, and upcoming calling metrics
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge variant={isAvailable ? 'success' : 'neutral'}>
            {isAvailable
              ? `${summary?.totalCampaigns ?? items.length} Campaign(s)`
              : `Upcoming: ${campaignOverview?.requiredModule || 'Campaign Management'}`}
          </StatusBadge>
          {isAvailable && (
            <Link
              to="/campaigns"
              className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
            >
              View all
            </Link>
          )}
        </div>
      </div>

      {isAvailable && summary && !isLoading && (
        <div className="grid grid-cols-3 gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-3 text-center text-xs sm:grid-cols-6">
          <div>
            <p className="text-[11px] text-slate-500">Total</p>
            <p className="font-semibold text-slate-900">{summary.totalCampaigns ?? 0}</p>
          </div>
          <div>
            <p className="text-[11px] text-slate-500">Draft</p>
            <p className="font-semibold text-slate-700">{summary.draft ?? 0}</p>
          </div>
          <div>
            <p className="text-[11px] text-emerald-700">Active</p>
            <p className="font-semibold text-emerald-800">{summary.active ?? 0}</p>
          </div>
          <div>
            <p className="text-[11px] text-amber-700">Paused</p>
            <p className="font-semibold text-amber-800">{summary.paused ?? 0}</p>
          </div>
          <div>
            <p className="text-[11px] text-indigo-700">Completed</p>
            <p className="font-semibold text-indigo-800">{summary.completed ?? 0}</p>
          </div>
          <div>
            <p className="text-[11px] text-rose-700">Cancelled</p>
            <p className="font-semibold text-rose-800">{summary.cancelled ?? 0}</p>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="space-y-3 p-5">
          <div className="h-8 w-full animate-pulse rounded bg-slate-100" />
          <div className="h-8 w-full animate-pulse rounded bg-slate-100" />
        </div>
      ) : !isAvailable ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <p className="text-sm font-medium text-slate-700">No campaigns available yet</p>
          <p className="mt-1 max-w-sm text-xs text-slate-500">
            Campaign progress, assigned lead totals, and remaining call counts will appear here once
            the Campaign Management module is implemented.
          </p>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <p className="text-sm font-medium text-slate-700">No campaigns in this range</p>
          <p className="mt-1 max-w-sm text-xs text-slate-500">
            Create a campaign to organize leads, schedules, and Staff assignments.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Campaign Name</th>
                <th className="px-4 py-3">Selected / Eligible</th>
                <th className="px-4 py-3">Completed</th>
                <th className="px-4 py-3">Remaining</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 bg-white">
              {items.map((campaign) => {
                const statusMeta = getCampaignStatusMeta(campaign.status);
                return (
                  <tr key={campaign._id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <Link
                        to={`/campaigns/${campaign._id}`}
                        className="font-medium text-indigo-700 hover:underline"
                      >
                        {campaign.name}
                      </Link>
                      {campaign.language && (
                        <p className="text-[11px] text-slate-500">
                          {getCampaignLanguageLabel(campaign.language)}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      <span className="font-semibold text-slate-900">
                        {campaign.totalLeads ?? 0}
                      </span>{' '}
                      /{' '}
                      <span className="font-semibold text-emerald-700">
                        {campaign.eligibleLeads ?? campaign.totalLeads ?? 0}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-500">
                      {campaign.completedCalls ?? '—'}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-500">
                      {campaign.remainingCalls ?? '—'}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
