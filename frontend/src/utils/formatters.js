export function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

export function formatRoleLabel(role) {
  if (role === 'admin') return 'Admin';
  if (role === 'staff') return 'Staff';
  return role || 'Unknown';
}

export const STAFF_PERMISSION_OPTIONS = [
  { key: 'dashboard:read', label: 'View Workspace Overview' },
  { key: 'leads:read', label: 'View Leads' },
  { key: 'calls:read', label: 'View Calls & Transcripts' },
  { key: 'followups:update', label: 'Update Follow-ups' },
];
