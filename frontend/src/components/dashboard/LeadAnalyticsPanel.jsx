import AnalyticsSectionCard from './AnalyticsSectionCard';

const LEAD_SLOTS = [
  'Lead Status Distribution',
  'Lead Source Distribution',
  'Course-wise Enquiries',
  'Admission Conversion Overview',
];

export default function LeadAnalyticsPanel({ leadAnalytics, isLoading = false }) {
  const isAvailable = Boolean(leadAnalytics?.available);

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
        <div className="text-sm text-slate-700">Live lead metrics connected.</div>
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
