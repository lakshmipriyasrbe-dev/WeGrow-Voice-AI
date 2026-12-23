const ROLES = Object.freeze({
  ADMIN: 'admin',
  STAFF: 'staff',
});

const PERMISSIONS = Object.freeze({
  USERS_READ: 'users:read',
  USERS_CREATE: 'users:create',
  USERS_UPDATE: 'users:update',
  USERS_DEACTIVATE: 'users:deactivate',
  AUDIT_LOGS_READ: 'audit_logs:read',
  DASHBOARD_READ: 'dashboard:read',
  LEADS_READ: 'leads:read',
  LEADS_IMPORT: 'leads:import',
  LEADS_CREATE: 'leads:create',
  LEADS_UPDATE: 'leads:update',
  LEADS_OPT_OUT: 'leads:opt_out',
  CAMPAIGNS_READ: 'campaigns:read',
  CAMPAIGNS_CREATE: 'campaigns:create',
  CAMPAIGNS_UPDATE: 'campaigns:update',
  AGENTS_READ: 'agents:read',
  AGENTS_CREATE: 'agents:create',
  AGENTS_UPDATE: 'agents:update',
  AGENTS_TEST: 'agents:test',
  KNOWLEDGE_READ: 'knowledge:read',
  KNOWLEDGE_CREATE: 'knowledge:create',
  KNOWLEDGE_UPDATE: 'knowledge:update',
  CALLS_READ: 'calls:read',
  CALLS_DISPATCH: 'calls:dispatch',
  FOLLOWUPS_UPDATE: 'followups:update',
  REPORTS_READ: 'reports:read',
  REPORTS_EXPORT: 'reports:export',
});

const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));

const STAFF_ASSIGNABLE_PERMISSIONS = Object.freeze([
  PERMISSIONS.DASHBOARD_READ,
  PERMISSIONS.LEADS_READ,
  PERMISSIONS.LEADS_OPT_OUT,
  PERMISSIONS.CAMPAIGNS_READ,
  PERMISSIONS.AGENTS_READ,
  PERMISSIONS.KNOWLEDGE_READ,
  PERMISSIONS.CALLS_READ,
  PERMISSIONS.FOLLOWUPS_UPDATE,
]);

const ROLE_DEFAULT_PERMISSIONS = Object.freeze({
  [ROLES.ADMIN]: [...ALL_PERMISSIONS],
  [ROLES.STAFF]: [...STAFF_ASSIGNABLE_PERMISSIONS],
});

function getDefaultPermissionsForRole(role) {
  return [...(ROLE_DEFAULT_PERMISSIONS[role] || [])];
}

module.exports = {
  ROLES,
  PERMISSIONS,
  ALL_PERMISSIONS,
  STAFF_ASSIGNABLE_PERMISSIONS,
  ROLE_DEFAULT_PERMISSIONS,
  getDefaultPermissionsForRole,
};
