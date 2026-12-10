import { Link } from 'react-router-dom';
import { ShieldCheck, Users } from 'lucide-react';
import StatusBadge from '../StatusBadge';

const MODULE_LABELS = [
  { key: 'auth', label: 'Authentication & RBAC' },
  { key: 'leads', label: 'Lead Management' },
  { key: 'campaigns', label: 'Campaign Management' },
  { key: 'aiAgents', label: 'AI Agents & Knowledge Base' },
  { key: 'calls', label: 'Calling & Call History' },
];

export default function TeamAndSecuritySummary({
  teamSummary,
  securitySummary,
  moduleAvailability = {},
  rangeLabel = 'Last 7 Days',
  isLoading = false,
}) {
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      {/* Real Team Summary from User collection */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">Team Accounts</h2>
          </div>
          <Link to="/users" className="text-xs font-medium text-indigo-600 hover:text-indigo-700">
            Manage
          </Link>
        </div>

        {isLoading ? (
          <div className="mt-4 space-y-2.5">
            <div className="h-5 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-5 w-3/4 animate-pulse rounded bg-slate-100" />
          </div>
        ) : (
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Total Users</dt>
              <dd className="mt-1 text-xl font-semibold text-slate-900">
                {teamSummary?.totalUsers ?? 0}
              </dd>
            </div>
            <div className="rounded-lg bg-emerald-50/70 p-3">
              <dt className="text-xs text-emerald-700">Active Staff</dt>
              <dd className="mt-1 text-xl font-semibold text-emerald-900">
                {teamSummary?.activeStaff ?? 0}
              </dd>
            </div>
            <div className="rounded-lg bg-indigo-50/70 p-3">
              <dt className="text-xs text-indigo-700">Active Admins</dt>
              <dd className="mt-1 text-xl font-semibold text-indigo-900">
                {teamSummary?.activeAdmins ?? 0}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Inactive</dt>
              <dd className="mt-1 text-xl font-semibold text-slate-700">
                {teamSummary?.inactiveUsers ?? 0}
              </dd>
            </div>
          </dl>
        )}
      </section>

      {/* Real Security Summary from AuditLog collection */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">Security Activity</h2>
          </div>
          <span className="text-xs text-slate-500">{rangeLabel}</span>
        </div>

        {isLoading ? (
          <div className="mt-4 space-y-2.5">
            <div className="h-5 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-5 w-3/4 animate-pulse rounded bg-slate-100" />
          </div>
        ) : (
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg bg-emerald-50/70 p-3">
              <dt className="text-xs text-emerald-700">Successful Logins</dt>
              <dd className="mt-1 text-xl font-semibold text-emerald-900">
                {securitySummary?.loginSuccessCount ?? 0}
              </dd>
            </div>
            <div className="rounded-lg bg-rose-50/70 p-3">
              <dt className="text-xs text-rose-700">Failed Logins</dt>
              <dd className="mt-1 text-xl font-semibold text-rose-900">
                {securitySummary?.loginFailedCount ?? 0}
              </dd>
            </div>
            <div className="rounded-lg bg-amber-50/70 p-3">
              <dt className="text-xs text-amber-800">Access Denied</dt>
              <dd className="mt-1 text-xl font-semibold text-amber-900">
                {securitySummary?.accessDeniedCount ?? 0}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Audit Events</dt>
              <dd className="mt-1 text-xl font-semibold text-slate-900">
                {securitySummary?.totalEventsInRange ?? 0}
              </dd>
            </div>
          </dl>
        )}
      </section>

      {/* Platform Module Readiness */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <h2 className="text-base font-semibold text-slate-900">Platform Module Status</h2>
        <p className="mt-0.5 text-xs text-slate-500">Live connection state across services</p>

        <ul className="mt-4 space-y-2.5">
          {MODULE_LABELS.map((item) => {
            const active = Boolean(moduleAvailability[item.key]);
            return (
              <li
                key={item.key}
                className="flex items-center justify-between text-xs font-medium text-slate-700"
              >
                <span>{item.label}</span>
                <StatusBadge variant={active ? 'success' : 'neutral'}>
                  {active ? 'Active' : 'Upcoming'}
                </StatusBadge>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
