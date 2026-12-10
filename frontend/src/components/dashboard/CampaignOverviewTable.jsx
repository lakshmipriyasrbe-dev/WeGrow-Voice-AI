import StatusBadge from '../StatusBadge';

export default function CampaignOverviewTable({ campaignOverview, isLoading = false }) {
  const isAvailable = Boolean(campaignOverview?.available);
  const items = campaignOverview?.items || [];

  return (
    <section className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Campaign Overview</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Assigned leads, completed calls, remaining queue, and campaign state
          </p>
        </div>
        <StatusBadge variant={isAvailable ? 'success' : 'neutral'}>
          {isAvailable
            ? `${items.length} Campaign(s)`
            : `Upcoming: ${campaignOverview?.requiredModule || 'Campaign Management'}`}
        </StatusBadge>
      </div>

      {isLoading ? (
        <div className="space-y-3 p-5">
          <div className="h-8 w-full animate-pulse rounded bg-slate-100" />
          <div className="h-8 w-full animate-pulse rounded bg-slate-100" />
        </div>
      ) : !isAvailable || items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <p className="text-sm font-medium text-slate-700">No campaigns available yet</p>
          <p className="mt-1 max-w-sm text-xs text-slate-500">
            Campaign progress, assigned lead totals, and remaining call counts will appear here once
            the Campaign Management module is implemented.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Campaign Name</th>
                <th className="px-4 py-3">Leads</th>
                <th className="px-4 py-3">Completed</th>
                <th className="px-4 py-3">Remaining</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 bg-white">
              {items.map((campaign) => (
                <tr key={campaign._id}>
                  <td className="px-4 py-3 font-medium text-slate-900">{campaign.name}</td>
                  <td className="px-4 py-3 text-slate-600">{campaign.totalLeads}</td>
                  <td className="px-4 py-3 text-slate-600">{campaign.completedCalls}</td>
                  <td className="px-4 py-3 text-slate-600">{campaign.remainingCalls}</td>
                  <td className="px-4 py-3">
                    <StatusBadge variant="info">{campaign.status}</StatusBadge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
