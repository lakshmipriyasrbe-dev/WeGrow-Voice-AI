import {
  CheckCircle2,
  Clock,
  Phone,
  PhoneCall,
  PhoneOff,
  Repeat,
  Timer,
  UserCheck,
  UserMinus,
} from 'lucide-react';
import StatusBadge from '../StatusBadge';
import {
  formatInteger,
  formatPercent,
  formatReportDuration,
} from '../../services/reportService';

export default function ReportsKpiGrid({ summary, isSimulatedOnly = true, isLoading = false }) {
  if (isLoading && !summary) {
    return (
      <section aria-label="Report Key Metrics" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 9 }).map((_, idx) => (
          <div key={idx} className="h-28 animate-pulse rounded-xl border border-slate-200 bg-white p-4" />
        ))}
      </section>
    );
  }

  const s = summary || {};
  const dryRunCount = s.dryRunCalls ?? 0;
  const eligibleDenominator = s.eligibleTelephonySessions ?? 0;
  const durationSamples = s.durationSampleCount ?? 0;

  const cards = [
    {
      key: 'totalCalls',
      label: 'Total Calls / Sessions',
      value: formatInteger(s.totalCalls ?? 0),
      description: `Distinct CallSession records (${formatInteger(dryRunCount)} compliance dry-run).`,
      icon: Phone,
    },
    {
      key: 'totalCallAttempts',
      label: 'Total Call Attempts',
      value: formatInteger(s.totalCallAttempts ?? 0),
      description: 'Separate CallAttempt dial records (retries do not inflate session totals).',
      icon: Repeat,
    },
    {
      key: 'connectedCalls',
      label: 'Connected Calls',
      value: formatInteger(s.connectedCalls ?? 0),
      description: 'Simulated sessions reaching answered/in-progress/handover/opted-out/completed.',
      icon: PhoneCall,
    },
    {
      key: 'connectionRatePct',
      label: 'Connection Rate',
      value: formatPercent(s.connectionRatePct ?? 0),
      description: `Connected / ${formatInteger(eligibleDenominator)} eligible telephony sessions (dry-run excluded).`,
      icon: CheckCircle2,
    },
    {
      key: 'interestedStudents',
      label: 'Interested Students',
      value: formatInteger(s.interestedStudents ?? 0),
      description: 'Distinct leads whose latest applicable outcome is high or medium interest.',
      icon: UserCheck,
    },
    {
      key: 'actionablePendingFollowUps',
      label: 'Actionable Pending Follow-ups',
      value: formatInteger(s.actionablePendingFollowUps ?? s.pendingFollowUps ?? 0),
      description: 'Scheduled callbacks plus pending follow-ups on connected or handover sessions.',
      icon: Clock,
    },
    {
      key: 'avgDurationSec',
      label: 'Average Call Duration',
      value: formatReportDuration(s.avgDurationSec),
      description:
        durationSamples > 0
          ? `Average across ${formatInteger(durationSamples)} valid connected session(s).`
          : 'No valid completed duration samples (N/A).',
      icon: Timer,
    },
    {
      key: 'handoverCount',
      label: 'Human Handover Count',
      value: formatInteger(s.handoverCount ?? 0),
      description: 'Sessions flagged as requiring human counselor follow-up.',
      icon: PhoneOff,
    },
    {
      key: 'optOutCount',
      label: 'Opt-out Count',
      value: formatInteger(s.optOutCount ?? 0),
      description: 'Sessions where explicit student opt-out / DNC was detected.',
      icon: UserMinus,
    },
  ];

  return (
    <section aria-label="Report Key Metrics" className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map((card) => {
        const Icon = card.icon;
        return (
          <article
            key={card.key}
            title={card.description}
            className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                {card.label}
              </p>
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                <Icon className="h-4 w-4" />
              </div>
            </div>
            <div className="mt-2 flex items-baseline justify-between gap-2">
              <p className="text-2xl font-semibold tracking-tight text-slate-900">{card.value}</p>
              {isSimulatedOnly && <StatusBadge variant="warning">Simulated</StatusBadge>}
            </div>
            <p className="mt-2 text-xs text-slate-500">{card.description}</p>
          </article>
        );
      })}
    </section>
  );
}
