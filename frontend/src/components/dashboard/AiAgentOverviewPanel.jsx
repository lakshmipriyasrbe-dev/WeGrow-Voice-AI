import { Link } from 'react-router-dom';
import { BookOpen, Bot } from 'lucide-react';
import StatusBadge from '../StatusBadge';

export default function AiAgentOverviewPanel({ aiAgentOverview, isLoading = false }) {
  const isAvailable = Boolean(aiAgentOverview?.available);
  const summary = aiAgentOverview?.summary || {};
  const knowledgeSummary = aiAgentOverview?.knowledgeSummary || {};

  return (
    <section
      aria-label="AI Agents and Knowledge Overview"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-indigo-600" />
          <h2 className="text-base font-semibold text-slate-900">
            AI Agents &amp; Knowledge Overview
          </h2>
        </div>

        <div className="flex items-center gap-3">
          {isAvailable && (
            <>
              <Link
                to="/agents"
                className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
              >
                Manage Agents
              </Link>
              <Link
                to="/knowledge"
                className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
              >
                Manage Knowledge
              </Link>
            </>
          )}
          <StatusBadge variant={isAvailable ? 'success' : 'neutral'}>
            {isAvailable ? 'Live Data' : 'Upcoming'}
          </StatusBadge>
        </div>
      </div>

      {isLoading ? (
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-6">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div key={n} className="h-14 animate-pulse rounded-lg bg-slate-100" />
          ))}
        </div>
      ) : !isAvailable ? (
        <div className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
          <p className="text-sm font-medium text-slate-700">Available in upcoming module</p>
          <p className="mt-1 text-xs text-slate-500">
            AI Agent readiness and approved Knowledge metrics will appear here once enabled.
          </p>
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* AI Agent Metrics */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <Bot className="h-3.5 w-3.5 text-indigo-600" />
              <span>AI Agents ({summary.totalAgents ?? 0})</span>
            </div>
            <dl className="grid grid-cols-3 gap-2.5 text-sm sm:grid-cols-6">
              <div className="rounded-lg bg-slate-50 p-2.5">
                <dt className="text-[11px] text-slate-500">Total Agents</dt>
                <dd className="mt-0.5 text-base font-semibold text-slate-900">
                  {summary.totalAgents ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-emerald-50/70 p-2.5">
                <dt className="text-[11px] text-emerald-700">Active</dt>
                <dd className="mt-0.5 text-base font-semibold text-emerald-900">
                  {summary.active ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-amber-50/70 p-2.5">
                <dt className="text-[11px] text-amber-800">Inactive</dt>
                <dd className="mt-0.5 text-base font-semibold text-amber-900">
                  {summary.inactive ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-slate-50 p-2.5">
                <dt className="text-[11px] text-slate-500">Draft</dt>
                <dd className="mt-0.5 text-base font-semibold text-slate-800">
                  {summary.draft ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-slate-50 p-2.5">
                <dt className="text-[11px] text-slate-500">Archived</dt>
                <dd className="mt-0.5 text-base font-semibold text-slate-700">
                  {summary.archived ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-rose-50/70 p-2.5">
                <dt className="text-[11px] text-rose-700">Unsynced</dt>
                <dd className="mt-0.5 text-base font-semibold text-rose-900">
                  {summary.unsyncedPending ?? 0}
                </dd>
              </div>
            </dl>
          </div>

          {/* Knowledge Base Metrics */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
              <BookOpen className="h-3.5 w-3.5 text-indigo-600" />
              <span>Knowledge Base ({knowledgeSummary.totalVersions ?? 0} Versions)</span>
            </div>
            <dl className="grid grid-cols-3 gap-2.5 text-sm sm:grid-cols-5">
              <div className="rounded-lg bg-slate-50 p-2.5">
                <dt className="text-[11px] text-slate-500">Series</dt>
                <dd className="mt-0.5 text-base font-semibold text-slate-900">
                  {knowledgeSummary.totalSeries ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-slate-50 p-2.5">
                <dt className="text-[11px] text-slate-500">Versions</dt>
                <dd className="mt-0.5 text-base font-semibold text-slate-900">
                  {knowledgeSummary.totalVersions ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-emerald-50/70 p-2.5">
                <dt className="text-[11px] text-emerald-700">Approved</dt>
                <dd className="mt-0.5 text-base font-semibold text-emerald-900">
                  {knowledgeSummary.approved ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-amber-50/70 p-2.5">
                <dt className="text-[11px] text-amber-800">Draft</dt>
                <dd className="mt-0.5 text-base font-semibold text-amber-900">
                  {knowledgeSummary.draft ?? 0}
                </dd>
              </div>
              <div className="rounded-lg bg-slate-50 p-2.5">
                <dt className="text-[11px] text-slate-500">Archived</dt>
                <dd className="mt-0.5 text-base font-semibold text-slate-700">
                  {knowledgeSummary.archived ?? 0}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      )}
    </section>
  );
}
