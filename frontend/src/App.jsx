import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import ModuleOneLayout from './layouts/ModuleOneLayout';
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import WorkspaceHomePage from './pages/WorkspaceHomePage';
import LeadsPage from './pages/LeadsPage';
import LeadImportPage from './pages/LeadImportPage';
import CampaignsPage from './pages/CampaignsPage';
import CampaignDetailPage from './pages/CampaignDetailPage';
import CallsPage from './pages/CallsPage';
import CallDetailPage from './pages/CallDetailPage';
import ReportsPage from './pages/ReportsPage';
import KnowledgePage from './pages/KnowledgePage';
import KnowledgeSeriesDetailPage from './pages/KnowledgeSeriesDetailPage';
import AgentsPage from './pages/AgentsPage';
import AgentDetailPage from './pages/AgentDetailPage';
import UsersPage from './pages/UsersPage';
import AuditLogsPage from './pages/AuditLogsPage';
import UnauthorizedPage from './pages/UnauthorizedPage';

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/unauthorized" element={<UnauthorizedPage />} />

      {/* Authenticated routes (Admin + Staff) */}
      <Route element={<ProtectedRoute />}>
        <Route element={<ModuleOneLayout />}>
          <Route path="/home" element={<WorkspaceHomePage />} />

          {/* Lead Management (Admin + Staff with leads:read) */}
          <Route element={<ProtectedRoute requiredPermissions={['leads:read']} />}>
            <Route path="/leads" element={<LeadsPage />} />
          </Route>

          {/* Campaign Management (Admin + Staff with campaigns:read) */}
          <Route element={<ProtectedRoute requiredPermissions={['campaigns:read']} />}>
            <Route path="/campaigns" element={<CampaignsPage />} />
            <Route path="/campaigns/:id" element={<CampaignDetailPage />} />
          </Route>

          {/* Call History (Admin + Staff with calls:read) */}
          <Route element={<ProtectedRoute requiredPermissions={['calls:read']} />}>
            <Route path="/calls" element={<CallsPage />} />
            <Route path="/calls/:callSessionId" element={<CallDetailPage />} />
          </Route>

          {/* Knowledge Base (Admin + Staff with knowledge:read) */}
          <Route element={<ProtectedRoute requiredPermissions={['knowledge:read']} />}>
            <Route path="/knowledge" element={<KnowledgePage />} />
            <Route path="/knowledge/series/:seriesId" element={<KnowledgeSeriesDetailPage />} />
          </Route>

          {/* AI Agent Management (Admin + Staff with agents:read) */}
          <Route element={<ProtectedRoute requiredPermissions={['agents:read']} />}>
            <Route path="/agents" element={<AgentsPage />} />
            <Route path="/agents/:id" element={<AgentDetailPage />} />
          </Route>

          {/* Admin-only routes */}
          <Route element={<ProtectedRoute allowedRoles={['admin']} />}>
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route element={<ProtectedRoute requiredPermissions={['leads:import']} />}>
              <Route path="/leads/import" element={<LeadImportPage />} />
            </Route>
            <Route element={<ProtectedRoute requiredPermissions={['reports:read']} />}>
              <Route path="/reports" element={<ReportsPage />} />
            </Route>
            <Route path="/users" element={<UsersPage />} />
            <Route path="/audit-logs" element={<AuditLogsPage />} />
          </Route>
        </Route>
      </Route>

      <Route path="*" element={<Navigate to="/home" replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}
