import { Link } from 'react-router-dom';
import {
  BookOpen,
  Bot,
  Contact,
  FileText,
  KeyRound,
  Megaphone,
  PhoneCall,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import StatusBadge from '../components/StatusBadge';
import { formatDateTime, formatRoleLabel } from '../utils/formatters';

export default function WorkspaceHomePage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canReadLeads = permissions.has('leads:read');
  const canReadCampaigns = permissions.has('campaigns:read');
  const canReadCalls = permissions.has('calls:read');
  const canReadAgents = permissions.has('agents:read');
  const canReadKnowledge = permissions.has('knowledge:read');

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Welcome, {user?.name}
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Authenticated workspace for WeGrow Voice AI (Module 1 – Authentication &amp; Access Control).
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="h-5 w-5 text-indigo-600" />
              <h2 className="text-base font-semibold text-slate-900">Session Profile</h2>
            </div>
            <StatusBadge variant={isAdmin ? 'info' : 'neutral'}>
              {formatRoleLabel(user?.role)}
            </StatusBadge>
          </div>

          <dl className="mt-4 space-y-3 text-sm">
            <div className="flex justify-between border-b border-slate-100 pb-2">
              <dt className="text-slate-500">Email</dt>
              <dd className="font-medium text-slate-900">{user?.email}</dd>
            </div>
            <div className="flex justify-between border-b border-slate-100 pb-2">
              <dt className="text-slate-500">Account Status</dt>
              <dd>
                <StatusBadge variant={user?.isActive ? 'success' : 'danger'}>
                  {user?.isActive ? 'Active' : 'Inactive'}
                </StatusBadge>
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Last Login</dt>
              <dd className="font-medium text-slate-700">{formatDateTime(user?.lastLoginAt)}</dd>
            </div>
          </dl>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-5 w-5 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">Assigned Permissions</h2>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            {(user?.permissions || []).length > 0 ? (
              user.permissions.map((perm) => (
                <span
                  key={perm}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs text-slate-700"
                >
                  {perm}
                </span>
              ))
            ) : (
              <p className="text-sm text-slate-500">No explicit permissions assigned.</p>
            )}
          </div>
        </section>
      </div>

      {isAdmin ? (
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Link
            to="/users"
            className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                <Users className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                  Manage Staff Accounts
                </h3>
                <p className="text-xs text-slate-500">
                  Create, update, and activate or deactivate Staff users.
                </p>
              </div>
            </div>
          </Link>

          <Link
            to="/audit-logs"
            className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                <FileText className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                  Review Security Audit Logs
                </h3>
                <p className="text-xs text-slate-500">
                  Inspect logins, user changes, and unauthorized access attempts.
                </p>
              </div>
            </div>
          </Link>

          {canReadCalls && (
            <Link
              to="/calls"
              className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                  <PhoneCall className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                    Call History
                  </h3>
                  <p className="text-xs text-slate-500">
                    Review simulated call records, outcomes, and follow-up statuses.
                  </p>
                </div>
              </div>
            </Link>
          )}
        </section>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {canReadLeads && (
              <Link
                to="/leads"
                className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                    <Contact className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                      View Student Leads
                    </h3>
                    <p className="text-xs text-slate-500">
                      Review student enquiries and mark Do-Not-Call requests.
                    </p>
                  </div>
                </div>
              </Link>
            )}
            {canReadCampaigns && (
              <Link
                to="/campaigns"
                className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                    <Megaphone className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                      Assigned Campaigns
                    </h3>
                    <p className="text-xs text-slate-500">
                      View campaigns assigned to your Staff account and lead readiness.
                    </p>
                  </div>
                </div>
              </Link>
            )}
            {canReadCalls && (
              <Link
                to="/calls"
                className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                    <PhoneCall className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                      Call History
                    </h3>
                    <p className="text-xs text-slate-500">
                      Inspect call outcomes and follow-ups for assigned campaigns.
                    </p>
                  </div>
                </div>
              </Link>
            )}
            {canReadAgents && (
              <Link
                to="/agents"
                className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                    <Bot className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                      Active AI Agents
                    </h3>
                    <p className="text-xs text-slate-500">
                      Inspect synchronized active AI voice agents and supported languages.
                    </p>
                  </div>
                </div>
              </Link>
            )}
            {canReadKnowledge && (
              <Link
                to="/knowledge"
                className="group rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                    <BookOpen className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 group-hover:text-indigo-700">
                      Approved Knowledge Base
                    </h3>
                    <p className="text-xs text-slate-500">
                      Browse approved courses, fees, FAQs, and admissions policies.
                    </p>
                  </div>
                </div>
              </Link>
            )}
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">
            Your Staff account is active. AI call execution and follow-up queues will appear here
            once upcoming calling modules are enabled.
          </div>
        </div>
      )}
    </div>
  );
}
