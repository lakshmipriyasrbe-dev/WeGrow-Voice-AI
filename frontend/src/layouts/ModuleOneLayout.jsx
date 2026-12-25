import { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  BarChart3,
  BookOpen,
  Bot,
  Contact,
  FileText,
  Home,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  PhoneCall,
  ShieldCheck,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { extractApiErrorMessage } from '../services/api';
import { formatRoleLabel } from '../utils/formatters';

export default function ModuleOneLayout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');

  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canReadLeads = permissions.has('leads:read');
  const canImportLeads = isAdmin && permissions.has('leads:import');
  const canReadCampaigns = permissions.has('campaigns:read');
  const canReadCalls = permissions.has('calls:read');
  const canReadReports = isAdmin && permissions.has('reports:read');
  const canReadAgents = permissions.has('agents:read');
  const canReadKnowledge = permissions.has('knowledge:read');

  const navItems = [
    { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard, show: isAdmin },
    { to: '/home', label: 'Workspace', icon: Home, show: true },
    { to: '/leads', label: 'Leads', icon: Contact, show: canReadLeads },
    { to: '/leads/import', label: 'Import Leads', icon: Upload, show: canImportLeads },
    { to: '/campaigns', label: 'Campaigns', icon: Megaphone, show: canReadCampaigns },
    { to: '/calls', label: 'Call History', icon: PhoneCall, show: canReadCalls },
    { to: '/reports', label: 'Reports & Analytics', icon: BarChart3, show: canReadReports },
    { to: '/agents', label: 'AI Agents', icon: Bot, show: canReadAgents },
    { to: '/knowledge', label: 'Knowledge Base', icon: BookOpen, show: canReadKnowledge },
    { to: '/users', label: 'User Management', icon: Users, show: isAdmin },
    { to: '/audit-logs', label: 'Audit Logs', icon: FileText, show: isAdmin },
  ].filter((item) => item.show);

  async function handleLogout() {
    if (isLoggingOut) {
      return;
    }
    setLogoutError('');
    setIsLoggingOut(true);
    try {
      await logout();
      setMobileMenuOpen(false);
      navigate('/login', { replace: true });
    } catch (err) {
      setLogoutError(extractApiErrorMessage(err, 'Unable to sign out. Please try again.'));
    } finally {
      setIsLoggingOut(false);
    }
  }

  const sidebarContent = (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-slate-900 text-slate-100">
      <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
            <PhoneCall className="h-5 w-5" />
          </div>
          <div>
            <p className="text-sm font-semibold tracking-tight text-white">WeGrow Voice AI</p>
            <p className="text-[11px] text-slate-400">Skill Campus Platform</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="Close navigation menu"
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white lg:hidden"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <nav
        className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 py-3"
        aria-label="Primary Navigation"
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              onClick={() => setMobileMenuOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`
              }
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{item.label}</span>
            </NavLink>
          );
        })}
      </nav>

      <div className="shrink-0 border-t border-slate-800 p-4">
        <div className="rounded-lg bg-slate-800/70 p-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-indigo-400" />
            <span className="truncate text-sm font-medium text-white">{user?.name}</span>
          </div>
          <p className="mt-0.5 truncate text-xs text-slate-400">{user?.email}</p>
          <span className="mt-2 inline-block rounded bg-indigo-500/20 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
            {formatRoleLabel(user?.role)}
          </span>
        </div>

        {logoutError && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-rose-500/40 bg-rose-950/70 px-3 py-2 text-xs text-rose-200"
          >
            {logoutError}
          </div>
        )}

        <button
          type="button"
          onClick={handleLogout}
          disabled={isLoggingOut}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm font-medium text-slate-100 transition-colors hover:border-slate-600 hover:bg-slate-700 hover:text-white focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:ring-offset-2 focus:ring-offset-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{isLoggingOut ? 'Signing out...' : 'Sign out'}</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 lg:flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:fixed lg:inset-y-0 lg:flex lg:w-64 lg:flex-col">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-50 flex h-full w-64 max-w-xs flex-col">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex min-h-screen flex-1 flex-col lg:pl-64">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-slate-200 bg-white px-4 sm:px-6 lg:hidden">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Open navigation menu"
            className="rounded-lg p-2 text-slate-600 hover:bg-slate-100"
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="text-sm font-semibold text-slate-900">WeGrow Voice AI</span>
          <span className="rounded bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700">
            {formatRoleLabel(user?.role)}
          </span>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8">
          <div className="mx-auto max-w-6xl">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
