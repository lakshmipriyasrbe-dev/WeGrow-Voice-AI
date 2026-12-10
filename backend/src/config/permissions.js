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
  CALLS_READ: 'calls:read',
  FOLLOWUPS_UPDATE: 'followups:update',
});

const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));

const STAFF_ASSIGNABLE_PERMISSIONS = Object.freeze([
  PERMISSIONS.DASHBOARD_READ,
  PERMISSIONS.LEADS_READ,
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
