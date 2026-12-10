import { useEffect, useState } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { STAFF_PERMISSION_OPTIONS } from '../utils/formatters';

const DEFAULT_STAFF_PERMS = STAFF_PERMISSION_OPTIONS.map((p) => p.key);

export default function UserFormModal({
  isOpen,
  mode = 'create',
  initialUser = null,
  isSubmitting = false,
  apiError = '',
  onSubmit,
  onClose,
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [permissions, setPermissions] = useState(DEFAULT_STAFF_PERMS);
  const [isActive, setIsActive] = useState(true);
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    if (mode === 'edit' && initialUser) {
      setName(initialUser.name || '');
      setEmail(initialUser.email || '');
      setPassword('');
      setPermissions(initialUser.permissions || DEFAULT_STAFF_PERMS);
      setIsActive(initialUser.isActive !== false);
    } else {
      setName('');
      setEmail('');
      setPassword('');
      setPermissions(DEFAULT_STAFF_PERMS);
      setIsActive(true);
    }
    setShowPassword(false);
    setValidationError('');
  }, [isOpen, mode, initialUser]);

  if (!isOpen) return null;

  const isEditingAdmin = mode === 'edit' && initialUser?.role === 'admin';

  function togglePermission(key) {
    setPermissions((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  }

  function handleSubmit(e) {
    e.preventDefault();
    setValidationError('');

    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setValidationError('Full name must be at least 2 characters.');
      return;
    }

    if (mode === 'create') {
      const trimmedEmail = email.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        setValidationError('Please enter a valid email address.');
        return;
      }
      if (password.length < 12 || password.length > 128) {
        setValidationError('Passphrase must be between 12 and 128 characters (spaces allowed).');
        return;
      }
      if (password.trim().length === 0) {
        setValidationError('Passphrase cannot be only spaces.');
        return;
      }

      onSubmit({
        name: trimmedName,
        email: trimmedEmail,
        password,
        role: 'staff',
        permissions,
        isActive,
      });
      return;
    }

    const payload = {
      name: trimmedName,
      isActive,
    };

    if (!isEditingAdmin) {
      payload.permissions = permissions;
    }

    if (password.length > 0) {
      if (password.length < 12 || password.length > 128 || password.trim().length === 0) {
        setValidationError('New passphrase must be 12–128 characters (spaces allowed).');
        return;
      }
      payload.password = password;
    }

    onSubmit(payload);
  }

  const displayError = validationError || apiError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="user-modal-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 id="user-modal-title" className="text-lg font-semibold text-slate-900">
              {mode === 'create' ? 'Create Staff Account' : 'Edit User Account'}
            </h2>
            <p className="text-xs text-slate-500">
              {mode === 'create'
                ? 'Add a new Staff member with controlled permissions.'
                : `Updating ${initialUser?.email || 'account'}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5" noValidate>
          {displayError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700"
            >
              {displayError}
            </div>
          )}

          <div>
            <label htmlFor="user-name" className="block text-sm font-medium text-slate-700">
              Full Name
            </label>
            <input
              id="user-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g., Priya Kumar"
              required
              className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
          </div>

          {mode === 'create' ? (
            <div>
              <label htmlFor="user-email" className="block text-sm font-medium text-slate-700">
                Email Address
              </label>
              <input
                id="user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="staff@wegrow.local"
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>
          ) : (
            <div>
              <span className="block text-sm font-medium text-slate-700">Role</span>
              <p className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm font-medium capitalize text-slate-700">
                {initialUser?.role}
              </p>
            </div>
          )}

          <div>
            <label htmlFor="user-password" className="block text-sm font-medium text-slate-700">
              {mode === 'create' ? 'Initial Passphrase' : 'Reset Passphrase (optional)'}
            </label>
            <div className="relative mt-1">
              <input
                id="user-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={
                  mode === 'create'
                    ? 'Minimum 12 characters (passphrases allowed)'
                    : 'Leave blank to keep existing passphrase'
                }
                className="w-full rounded-lg border border-slate-300 py-2 pl-3.5 pr-10 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide passphrase' : 'Show passphrase'}
                className="absolute inset-y-0 right-0 flex items-center pr-3 text-slate-400 hover:text-slate-600"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              12–128 characters. Spaces and passphrases are allowed; common passwords are rejected.
            </p>
          </div>

          {!isEditingAdmin && (
            <div>
              <span className="block text-sm font-medium text-slate-700">Staff Permissions</span>
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {STAFF_PERMISSION_OPTIONS.map((perm) => (
                  <label
                    key={perm.key}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      checked={permissions.includes(perm.key)}
                      onChange={() => togglePermission(perm.key)}
                      className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>{perm.label}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5">
            <div>
              <span className="block text-sm font-medium text-slate-800">Account Active</span>
              <span className="text-xs text-slate-500">
                Inactive accounts cannot sign in and active sessions are invalidated.
              </span>
            </div>
            <input
              id="user-active-toggle"
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              aria-label="Account Active"
              className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
            />
          </div>

          <div className="flex justify-end gap-3 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {isSubmitting
                ? 'Saving...'
                : mode === 'create'
                  ? 'Create Staff'
                  : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
