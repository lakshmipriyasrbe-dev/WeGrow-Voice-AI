import { useState } from 'react';
import { Link } from 'react-router-dom';
import StatusBadge from '../StatusBadge';
import {
  formatDateTime,
  getLanguageLabel,
  getLeadStatusMeta,
  getSourceLabel,
  getTelephonyStateMeta,
} from '../../utils/formatters';

const TABS = [
  { key: 'security', label: 'Security & Team' },
  { key: 'leads', label: 'Lead Updates' },
  { key: 'calls', label: 'Latest Calls' },
  { key: 'campaigns', label: 'Campaigns' },
  { key: 'aiAgents', label: 'AI Agents' },
];

export default function RecentActivitiesFeed({
  recentActivities,
  moduleAvailability = {},
  isLoading = false,
}) {
  const [activeTab, setActiveTab] = useState('security');

  const securityEvents = recentActivities?.securityEvents || [];
  const callEvents = recentActivities?.calls || [];
  const leadEvents = recentActivities?.leads || [];
  const campaignEvents = recentActivities?.campaigns || [];
  const aiAgentEvents = recentActivities?.aiAgents || [];
  const callsAvailable = Boolean(moduleAvailability?.calls) || callEvents.length > 0;
  const campaignsAvailable = Boolean(moduleAvailability?.campaigns) || campaignEvents.length > 0;
  const aiAgentsAvailable = Boolean(moduleAvailability?.aiAgents) || aiAgentEvents.length > 0;

  return (
    <section className="flex flex-col rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Recent Activities</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Latest security events, student leads, and upcoming operational streams
          </p>
        </div>
        <Link to="/audit-logs" className="text-xs font-medium text-indigo-600 hover:text-indigo-700">
          View all audit logs
        </Link>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-slate-200 bg-slate-50 px-4 py-2">
        {TABS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === tab.key
                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="flex-1 p-5">
        {isLoading ? (
          <div className="space-y-3">
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
          </div>
        ) : activeTab === 'security' ? (
          securityEvents.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm font-medium text-slate-700">No security activity in this range</p>
              <p className="mt-1 text-xs text-slate-500">
                Authentication and user management events will appear here automatically.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {securityEvents.map((event) => (
                <li
                  key={event._id}
                  className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-900">
                        {event.action}
                      </span>
                      <StatusBadge variant={event.status === 'success' ? 'success' : 'danger'}>
                        {event.status}
                      </StatusBadge>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {event.actorEmail || 'System'} • {event.resourceType}
                      {event.actorRole ? ` (${event.actorRole})` : ''}
                    </p>
                  </div>
                  <span className="whitespace-nowrap text-xs text-slate-500">
                    {formatDateTime(event.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )
        ) : activeTab === 'calls' && callsAvailable ? (
          callEvents.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm font-medium text-slate-700">No call activity in this range</p>
              <p className="mt-1 text-xs text-slate-500">
                Simulated call executions and outcomes will appear here automatically.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {callEvents.map((call) => {
                const stateMeta = getTelephonyStateMeta(call.telephonyState);
                return (
                  <li
                    key={call._id}
                    className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to={`/calls/${call._id}`}
                          className="text-xs font-semibold text-indigo-700 hover:underline"
                        >
                          {call.studentName || 'Unknown Student'}
                        </Link>
                        <StatusBadge variant={stateMeta.variant}>{stateMeta.label}</StatusBadge>
                        {call.isSimulated && <StatusBadge variant="warning">Simulated</StatusBadge>}
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {call.campaignName || '—'} • {call.maskedMobile || '—'}
                      </p>
                    </div>
                    <span className="whitespace-nowrap text-xs text-slate-500">
                      {formatDateTime(call.createdAt)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )
        ) : activeTab === 'leads' ? (
          leadEvents.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm font-medium text-slate-700">No student leads in this range</p>
              <p className="mt-1 text-xs text-slate-500">
                Imported or manually added student leads will appear here.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {leadEvents.map((lead) => {
                const statusMeta = getLeadStatusMeta(lead.status);
                return (
                  <li
                    key={lead._id}
                    className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-slate-900">
                          {lead.studentName}
                        </span>
                        <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {lead.course || 'Unspecified Course'} •{' '}
                        {getLanguageLabel(lead.preferredLanguage)} • {getSourceLabel(lead.source)}
                      </p>
                    </div>
                    <span className="whitespace-nowrap text-xs text-slate-500">
                      {formatDateTime(lead.createdAt)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )
        ) : activeTab === 'campaigns' && campaignsAvailable ? (
          campaignEvents.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm font-medium text-slate-700">No campaign activity in this range</p>
              <p className="mt-1 text-xs text-slate-500">
                Campaign creation, staff assignment, and lifecycle updates will appear here.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {campaignEvents.map((event) => (
                <li
                  key={event._id}
                  className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-900">
                        {event.action}
                      </span>
                      <StatusBadge variant={event.status === 'success' ? 'success' : 'danger'}>
                        {event.status}
                      </StatusBadge>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {event.actorEmail || 'System'} • {event.resourceType}
                      {event.actorRole ? ` (${event.actorRole})` : ''}
                    </p>
                  </div>
                  <span className="whitespace-nowrap text-xs text-slate-500">
                    {formatDateTime(event.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )
        ) : activeTab === 'aiAgents' && aiAgentsAvailable ? (
          aiAgentEvents.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-sm font-medium text-slate-700">No AI Agent or Knowledge activity in this range</p>
              <p className="mt-1 text-xs text-slate-500">
                Agent configurations, lifecycle updates, and Knowledge approvals will appear here.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {aiAgentEvents.map((event) => (
                <li
                  key={event._id}
                  className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-900">
                        {event.action}
                      </span>
                      <StatusBadge variant={event.status === 'success' ? 'success' : 'danger'}>
                        {event.status}
                      </StatusBadge>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {event.actorEmail || 'System'} • {event.resourceType}
                      {event.actorRole ? ` (${event.actorRole})` : ''}
                    </p>
                  </div>
                  <span className="whitespace-nowrap text-xs text-slate-500">
                    {formatDateTime(event.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )
        ) : (
          <div className="flex min-h-36 flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
            <p className="text-sm font-medium text-slate-700">Available in upcoming module</p>
            <p className="mt-1 max-w-sm text-xs text-slate-500">
              {activeTab === 'calls' &&
                'Recent outbound/inbound call activity will appear once the Calling module is enabled.'}
              {activeTab === 'campaigns' &&
                'Recent campaign actions will appear once the Campaign Management module is enabled.'}
              {activeTab === 'aiAgents' &&
                'Recent AI Agent and Knowledge updates will appear once Module 5 is active.'}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
