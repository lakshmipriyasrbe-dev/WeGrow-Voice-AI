import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart3,
  Bot,
  FileText,
  Info,
  Megaphone,
  PhoneCall,
  Upload,
  Users,
  X,
} from 'lucide-react';
import StatusBadge from '../StatusBadge';
import { useAuth } from '../../context/AuthContext';

const UPCOMING_ACTIONS = [
  {
    key: 'import-leads',
    label: 'Import Leads',
    description: 'Upload Excel/CSV student enquiries',
    moduleName: 'Lead Management module',
    to: '/leads/import',
    icon: Upload,
  },
  {
    key: 'create-campaign',
    label: 'Create Campaign',
    description: 'Organize target leads and schedules',
    moduleName: 'Campaign Management module',
    to: '/campaigns?create=1',
    icon: Megaphone,
  },
  {
    key: 'view-call-logs',
    label: 'View Call Logs',
    description: 'Inspect call outcomes & transcripts',
    moduleName: 'Calling & Call History module',
    to: '/calls',
    icon: PhoneCall,
  },
  {
    key: 'manage-ai-agent',
    label: 'Manage AI Agent',
    description: 'Configure Tamil/English voice agents & knowledge',
    moduleName: 'AI Agent Management module',
    to: '/agents',
    icon: Bot,
  },
];

export default function QuickActionsBar({ moduleAvailability = {} }) {
  const [notice, setNotice] = useState('');
  const { user } = useAuth();
  const userPermissions = new Set(user?.permissions || []);
  const canImportLeads = user?.role === 'admin' && userPermissions.has('leads:import');
  const canCreateCampaign = user?.role === 'admin' && userPermissions.has('campaigns:create');
  const canReadCalls = userPermissions.has('calls:read');
  const canManageAgents =
    user?.role === 'admin' &&
    (userPermissions.has('agents:read') || userPermissions.has('agents:create'));
  const canViewReports = user?.role === 'admin' && userPermissions.has('reports:read');

  return (
    <section aria-label="Quick Actions" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
          Quick Actions
        </h2>
        <div className="flex items-center gap-2">
          {canViewReports && (
            <Link
              to="/reports"
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100/70"
            >
              <BarChart3 className="h-3.5 w-3.5 text-indigo-600" />
              View Reports
            </Link>
          )}
          <Link
            to="/users"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Users className="h-3.5 w-3.5 text-indigo-600" />
            Manage Staff
          </Link>
          <Link
            to="/audit-logs"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <FileText className="h-3.5 w-3.5 text-indigo-600" />
            Audit Logs
          </Link>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs font-medium text-indigo-900"
        >
          <div className="flex items-center gap-2">
            <Info className="h-4 w-4 shrink-0 text-indigo-600" />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice('')}
            aria-label="Dismiss module notice"
            className="rounded p-0.5 text-indigo-600 hover:bg-indigo-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {UPCOMING_ACTIONS.map((action) => {
          const Icon = action.icon;
          const isReady =
            (action.key === 'import-leads' && moduleAvailability.leads && canImportLeads) ||
            (action.key === 'create-campaign' &&
              moduleAvailability.campaigns &&
              canCreateCampaign) ||
            (action.key === 'view-call-logs' && canReadCalls) ||
            (action.key === 'manage-ai-agent' && moduleAvailability.aiAgents && canManageAgents);

          if (isReady && action.to) {
            return (
              <Link
                key={action.key}
                to={action.to}
                className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 text-left shadow-xs transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                    <Icon className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-slate-900">{action.label}</p>
                    <p className="mt-0.5 text-xs text-slate-500">{action.description}</p>
                  </div>
                </div>
                <StatusBadge variant="success">Active</StatusBadge>
              </Link>
            );
          }

          return (
            <button
              key={action.key}
              type="button"
              onClick={() => {
                if (!isReady) {
                  setNotice(
                    `${action.label} is not active yet. It will be enabled in the upcoming ${action.moduleName}.`
                  );
                }
              }}
              aria-disabled={!isReady}
              className="flex items-start justify-between gap-3 rounded-xl border border-dashed border-slate-300 bg-white p-4 text-left transition-colors hover:border-indigo-300 hover:bg-slate-50"
            >
              <div className="flex items-start gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                  <Icon className="h-4 w-4" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-slate-800">{action.label}</p>
                  <p className="mt-0.5 text-xs text-slate-500">{action.description}</p>
                </div>
              </div>
              <StatusBadge variant={isReady ? 'success' : 'warning'}>
                {isReady ? 'Active' : 'Upcoming'}
              </StatusBadge>
            </button>
          );
        })}
      </div>
    </section>
  );
}
