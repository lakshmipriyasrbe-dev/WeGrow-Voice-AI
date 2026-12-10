import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Search, UserCheck, UserX } from 'lucide-react';
import { createUser, listUsers, updateUser } from '../services/userService';
import { extractApiErrorMessage } from '../services/api';
import { formatDateTime, formatRoleLabel } from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';
import UserFormModal from '../components/UserFormModal';
import ConfirmDialog from '../components/ConfirmDialog';

export default function UsersPage() {
  const [users, setUsers] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 10, total: 0, pages: 1 });
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('staff');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState('create');
  const [selectedUser, setSelectedUser] = useState(null);
  const [modalError, setModalError] = useState('');
  const [isSubmittingModal, setIsSubmittingModal] = useState(false);

  const [confirmTarget, setConfirmTarget] = useState(null);
  const [isTogglingStatus, setIsTogglingStatus] = useState(false);

  const loadUsers = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const params = { page, limit: 10 };
      if (appliedSearch) params.search = appliedSearch;
      if (roleFilter) params.role = roleFilter;
      if (statusFilter) params.isActive = statusFilter;

      const data = await listUsers(params);
      setUsers(data.items || []);
      setPagination(data.pagination || { page: 1, limit: 10, total: 0, pages: 1 });
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load user accounts.'));
    } finally {
      setIsLoading(false);
    }
  }, [page, appliedSearch, roleFilter, statusFilter]);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    setPage(1);
    setAppliedSearch(searchInput.trim());
  }

  function openCreateModal() {
    setModalMode('create');
    setSelectedUser(null);
    setModalError('');
    setModalOpen(true);
  }

  function openEditModal(user) {
    setModalMode('edit');
    setSelectedUser(user);
    setModalError('');
    setModalOpen(true);
  }

  async function handleModalSubmit(payload) {
    setIsSubmittingModal(true);
    setModalError('');
    setSuccessMessage('');
    try {
      if (modalMode === 'create') {
        const res = await createUser(payload);
        setSuccessMessage(res.message || 'Staff account created successfully.');
      } else if (selectedUser) {
        const res = await updateUser(selectedUser._id, payload);
        setSuccessMessage(res.message || 'User account updated successfully.');
      }
      setModalOpen(false);
      await loadUsers();
    } catch (err) {
      setModalError(extractApiErrorMessage(err, 'Failed to save user account.'));
    } finally {
      setIsSubmittingModal(false);
    }
  }

  async function handleConfirmStatusToggle() {
    if (!confirmTarget) return;
    setIsTogglingStatus(true);
    setErrorMessage('');
    setSuccessMessage('');
    try {
      const nextActive = !confirmTarget.isActive;
      await updateUser(confirmTarget._id, { isActive: nextActive });
      setSuccessMessage(
        `${confirmTarget.name} has been ${nextActive ? 'activated' : 'deactivated'}.`
      );
      setConfirmTarget(null);
      await loadUsers();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to update account status.'));
      setConfirmTarget(null);
    } finally {
      setIsTogglingStatus(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            User Management
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Create Staff accounts, manage permissions, and control active access.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreateModal}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700"
        >
          <Plus className="h-4 w-4" />
          <span>Create Staff</span>
        </button>
      </div>

      {successMessage && (
        <div
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
          {successMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {errorMessage}
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <form onSubmit={handleSearchSubmit} className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="relative md:col-span-6">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search by name or email..."
              aria-label="Search users"
              className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
          </div>

          <div className="md:col-span-2">
            <select
              value={roleFilter}
              onChange={(e) => {
                setPage(1);
                setRoleFilter(e.target.value);
              }}
              aria-label="Filter by role"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="staff">Staff Only</option>
              <option value="">All Roles</option>
              <option value="admin">Admin Only</option>
            </select>
          </div>

          <div className="md:col-span-2">
            <select
              value={statusFilter}
              onChange={(e) => {
                setPage(1);
                setStatusFilter(e.target.value);
              }}
              aria-label="Filter by status"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Status</option>
              <option value="true">Active</option>
              <option value="false">Inactive</option>
            </select>
          </div>

          <div className="flex gap-2 md:col-span-2">
            <button
              type="submit"
              className="flex-1 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800"
            >
              Search
            </button>
          </div>
        </form>
      </div>

      {/* Users Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="p-10 text-center text-sm text-slate-500">Loading user accounts...</div>
        ) : users.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-700">No user accounts found.</p>
            <p className="mt-1 text-xs text-slate-500">
              Try adjusting your search or create a new Staff account.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 sm:px-6">User</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Last Login</th>
                  <th className="px-4 py-3 text-right sm:px-6">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {users.map((item) => (
                  <tr key={item._id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3.5 sm:px-6">
                      <p className="font-medium text-slate-900">{item.name}</p>
                      <p className="text-xs text-slate-500">{item.email}</p>
                    </td>
                    <td className="px-4 py-3.5">
                      <StatusBadge variant={item.role === 'admin' ? 'info' : 'neutral'}>
                        {formatRoleLabel(item.role)}
                      </StatusBadge>
                    </td>
                    <td className="px-4 py-3.5">
                      <StatusBadge variant={item.isActive ? 'success' : 'danger'}>
                        {item.isActive ? 'Active' : 'Inactive'}
                      </StatusBadge>
                    </td>
                    <td className="px-4 py-3.5 text-xs text-slate-600">
                      {formatDateTime(item.lastLoginAt)}
                    </td>
                    <td className="px-4 py-3.5 text-right sm:px-6">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => openEditModal(item)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmTarget(item)}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${
                            item.isActive
                              ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                              : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                          }`}
                        >
                          {item.isActive ? (
                            <>
                              <UserX className="h-3.5 w-3.5" />
                              Deactivate
                            </>
                          ) : (
                            <>
                              <UserCheck className="h-3.5 w-3.5" />
                              Activate
                            </>
                          )}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <Pagination
          page={pagination.page}
          pages={pagination.pages}
          total={pagination.total}
          onPageChange={(nextPage) => setPage(nextPage)}
        />
      </div>

      <UserFormModal
        isOpen={modalOpen}
        mode={modalMode}
        initialUser={selectedUser}
        isSubmitting={isSubmittingModal}
        apiError={modalError}
        onSubmit={handleModalSubmit}
        onClose={() => setModalOpen(false)}
      />

      <ConfirmDialog
        isOpen={Boolean(confirmTarget)}
        title={confirmTarget?.isActive ? 'Deactivate User Account' : 'Activate User Account'}
        message={
          confirmTarget?.isActive
            ? `Are you sure you want to deactivate ${confirmTarget?.name}? Their active sessions will be invalidated immediately.`
            : `Are you sure you want to reactivate ${confirmTarget?.name} so they can sign in again?`
        }
        confirmLabel={confirmTarget?.isActive ? 'Deactivate' : 'Activate'}
        confirmVariant={confirmTarget?.isActive ? 'danger' : 'primary'}
        isSubmitting={isTogglingStatus}
        onConfirm={handleConfirmStatusToggle}
        onCancel={() => setConfirmTarget(null)}
      />
    </div>
  );
}
