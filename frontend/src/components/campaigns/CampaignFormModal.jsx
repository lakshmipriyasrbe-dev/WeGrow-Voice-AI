import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Search, X } from 'lucide-react';
import { getCampaignStaffOptions } from '../../services/campaignService';
import { extractApiErrorMessage } from '../../services/api';
import {
  CAMPAIGN_DAY_OPTIONS,
  CAMPAIGN_LANGUAGE_OPTIONS,
  CAMPAIGN_TIMEZONE_OPTIONS,
  DEFAULT_CAMPAIGN_TIMEZONE,
  extractDateKey,
  getTodayDateKeyInTimezone,
} from '../../utils/formatters';

const DEFAULT_ALLOWED_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function isValidTimezoneClient(tz) {
  const trimmed = String(tz || '').trim();
  if (!trimmed || /^[+-]\d{2}:?\d{2}$/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export default function CampaignFormModal({
  isOpen,
  mode = 'create',
  initialCampaign = null,
  isSubmitting = false,
  apiError = '',
  onSubmit,
  onClose,
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [objective, setObjective] = useState('');
  const [language, setLanguage] = useState('ta');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [timezone, setTimezone] = useState(DEFAULT_CAMPAIGN_TIMEZONE);
  const [startTime, setStartTime] = useState('09:30');
  const [endTime, setEndTime] = useState('19:30');
  const [allowedDays, setAllowedDays] = useState(DEFAULT_ALLOWED_DAYS);
  const [assignedStaff, setAssignedStaff] = useState([]);

  const [staffOptions, setStaffOptions] = useState([]);
  const [staffSearch, setStaffSearch] = useState('');
  const [isLoadingStaff, setIsLoadingStaff] = useState(false);
  const [staffLoadError, setStaffLoadError] = useState('');
  const [validationError, setValidationError] = useState('');

  const loadStaffOptions = useCallback(async () => {
    setIsLoadingStaff(true);
    setStaffLoadError('');
    try {
      const items = await getCampaignStaffOptions();
      setStaffOptions(Array.isArray(items) ? items : []);
    } catch (err) {
      setStaffLoadError(extractApiErrorMessage(err, 'Failed to load assignable Staff members.'));
    } finally {
      setIsLoadingStaff(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    loadStaffOptions();

    if (mode === 'edit' && initialCampaign) {
      setName(initialCampaign.name || '');
      setDescription(initialCampaign.description || '');
      setObjective(initialCampaign.objective || '');
      setLanguage(initialCampaign.language || 'ta');
      setStartDate(
        initialCampaign.startDateKey || extractDateKey(initialCampaign.startDate) || ''
      );
      setEndDate(initialCampaign.endDateKey || extractDateKey(initialCampaign.endDate) || '');
      setTimezone(initialCampaign.callingWindow?.timezone || DEFAULT_CAMPAIGN_TIMEZONE);
      setStartTime(initialCampaign.callingWindow?.startTime || '09:30');
      setEndTime(initialCampaign.callingWindow?.endTime || '19:30');
      setAllowedDays(
        Array.isArray(initialCampaign.callingWindow?.allowedDays) &&
          initialCampaign.callingWindow.allowedDays.length > 0
          ? initialCampaign.callingWindow.allowedDays
          : DEFAULT_ALLOWED_DAYS
      );
      const staffIds = (initialCampaign.assignedStaff || []).map((s) =>
        typeof s === 'object' && s !== null ? s._id : s
      );
      setAssignedStaff([...new Set(staffIds.filter(Boolean))]);
    } else {
      const todayKey = getTodayDateKeyInTimezone(DEFAULT_CAMPAIGN_TIMEZONE);
      setName('');
      setDescription('');
      setObjective('');
      setLanguage('ta');
      setStartDate(todayKey);
      setEndDate(todayKey);
      setTimezone(DEFAULT_CAMPAIGN_TIMEZONE);
      setStartTime('09:30');
      setEndTime('19:30');
      setAllowedDays(DEFAULT_ALLOWED_DAYS);
      setAssignedStaff([]);
    }
    setStaffSearch('');
    setValidationError('');
  }, [isOpen, mode, initialCampaign, loadStaffOptions]);

  if (!isOpen) return null;

  const isTerminalCampaign =
    mode === 'edit' &&
    (initialCampaign?.status === 'completed' || initialCampaign?.status === 'cancelled');

  function toggleDay(dayValue) {
    setAllowedDays((prev) =>
      prev.includes(dayValue) ? prev.filter((d) => d !== dayValue) : [...prev, dayValue]
    );
  }

  function toggleStaff(staffId) {
    setAssignedStaff((prev) => {
      const next = new Set(prev);
      if (next.has(staffId)) {
        next.delete(staffId);
      } else {
        next.add(staffId);
      }
      return [...next];
    });
  }

  function handleSubmit(e) {
    e.preventDefault();
    setValidationError('');

    if (isTerminalCampaign) {
      setValidationError(`Cannot modify a campaign that is ${initialCampaign.status}.`);
      return;
    }

    const trimmedName = name.trim();
    if (trimmedName.length < 2 || trimmedName.length > 120) {
      setValidationError('Campaign name must be between 2 and 120 characters.');
      return;
    }

    const trimmedObjective = objective.trim();
    if (trimmedObjective.length < 2 || trimmedObjective.length > 300) {
      setValidationError('Campaign objective must be between 2 and 300 characters.');
      return;
    }

    if (!startDate || !endDate) {
      setValidationError('Both start date and end date are required.');
      return;
    }

    if (endDate < startDate) {
      setValidationError('End date must be on or after the start date.');
      return;
    }

    const trimmedTimezone = timezone.trim();
    if (!isValidTimezoneClient(trimmedTimezone)) {
      setValidationError('Please enter a valid IANA timezone (e.g., Asia/Kolkata).');
      return;
    }

    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(startTime) || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(endTime)) {
      setValidationError('Calling start and end times must be in 24-hour HH:mm format.');
      return;
    }

    if (endTime <= startTime) {
      setValidationError('Calling end time must be later than calling start time.');
      return;
    }

    if (allowedDays.length === 0) {
      setValidationError('Select at least one allowed calling day.');
      return;
    }

    const payload = {
      name: trimmedName,
      description: description.trim(),
      objective: trimmedObjective,
      language,
      startDate,
      endDate,
      callingWindow: {
        timezone: trimmedTimezone,
        startTime,
        endTime,
        allowedDays,
      },
      assignedStaff: [...new Set(assignedStaff)],
    };

    onSubmit(payload);
  }

  const filteredStaff = staffOptions.filter((s) => {
    const q = staffSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      String(s.name || '').toLowerCase().includes(q) ||
      String(s.email || '').toLowerCase().includes(q)
    );
  });

  const displayError = validationError || apiError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="campaign-form-title"
    >
      <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 id="campaign-form-title" className="text-lg font-semibold text-slate-900">
              {mode === 'edit' ? 'Edit Campaign' : 'Create New Campaign'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {mode === 'edit'
                ? 'Update campaign details, schedule window, or assigned Staff members.'
                : 'New campaigns start in Draft status. Calendar dates default to Asia/Kolkata.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close campaign form"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5 px-6 py-5" noValidate>
          {displayError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700"
            >
              {displayError}
            </div>
          )}

          {isTerminalCampaign && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
              This campaign is marked as <strong>{initialCampaign.status}</strong> and cannot be
              edited.
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label
                htmlFor="campaign-name"
                className="block text-sm font-medium text-slate-700"
              >
                Campaign Name <span className="text-rose-500">*</span>
              </label>
              <input
                id="campaign-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                placeholder="e.g., December Full Stack Tamil Batch"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor="campaign-objective"
                className="block text-sm font-medium text-slate-700"
              >
                Campaign Objective <span className="text-rose-500">*</span>
              </label>
              <input
                id="campaign-objective"
                type="text"
                value={objective}
                onChange={(e) => setObjective(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                placeholder="e.g., Qualify student interest for January weekday cohort"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor="campaign-description"
                className="block text-sm font-medium text-slate-700"
              >
                Description
              </label>
              <textarea
                id="campaign-description"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                placeholder="Optional operational notes or target audience context"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="campaign-language"
                className="block text-sm font-medium text-slate-700"
              >
                Language <span className="text-rose-500">*</span>
              </label>
              <select
                id="campaign-language"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              >
                {CAMPAIGN_LANGUAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="campaign-timezone"
                className="block text-sm font-medium text-slate-700"
              >
                Timezone <span className="text-rose-500">*</span>
              </label>
              <select
                id="campaign-timezone"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              >
                {!CAMPAIGN_TIMEZONE_OPTIONS.some((t) => t.value === timezone) && timezone && (
                  <option value={timezone}>{timezone}</option>
                )}
                {CAMPAIGN_TIMEZONE_OPTIONS.map((tz) => (
                  <option key={tz.value} value={tz.value}>
                    {tz.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="campaign-start-date"
                className="block text-sm font-medium text-slate-700"
              >
                Start Date <span className="text-rose-500">*</span>
              </label>
              <input
                id="campaign-start-date"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="campaign-end-date"
                className="block text-sm font-medium text-slate-700"
              >
                End Date <span className="text-rose-500">*</span>
              </label>
              <input
                id="campaign-end-date"
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="campaign-start-time"
                className="block text-sm font-medium text-slate-700"
              >
                Calling Start Time <span className="text-rose-500">*</span>
              </label>
              <input
                id="campaign-start-time"
                type="time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>

            <div>
              <label
                htmlFor="campaign-end-time"
                className="block text-sm font-medium text-slate-700"
              >
                Calling End Time <span className="text-rose-500">*</span>
              </label>
              <input
                id="campaign-end-time"
                type="time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                disabled={isSubmitting || isTerminalCampaign}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              />
            </div>
          </div>

          {/* Allowed Calling Days */}
          <div>
            <span className="block text-sm font-medium text-slate-700">
              Allowed Calling Days <span className="text-rose-500">*</span>
            </span>
            <div className="mt-2 flex flex-wrap gap-2">
              {CAMPAIGN_DAY_OPTIONS.map((day) => {
                const checked = allowedDays.includes(day.value);
                return (
                  <label
                    key={day.value}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                      checked
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isSubmitting || isTerminalCampaign}
                      onChange={() => toggleDay(day.value)}
                      className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    {day.label}
                  </label>
                );
              })}
            </div>
          </div>

          {/* Assigned Staff */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="block text-sm font-medium text-slate-800">
                  Assigned Staff Members ({assignedStaff.length} selected)
                </span>
                <p className="text-xs text-slate-500">
                  Only active Staff accounts holding <span className="font-mono">campaigns:read</span>{' '}
                  are eligible.
                </p>
              </div>
              <button
                type="button"
                onClick={loadStaffOptions}
                disabled={isLoadingStaff}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                <RefreshCw className={`h-3 w-3 ${isLoadingStaff ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {staffOptions.length > 4 && (
              <div className="relative mt-2.5">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={staffSearch}
                  onChange={(e) => setStaffSearch(e.target.value)}
                  placeholder="Filter staff by name or email..."
                  aria-label="Filter assignable staff"
                  className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            )}

            {isLoadingStaff ? (
              <p className="mt-3 text-xs text-slate-500">Loading active Staff options...</p>
            ) : staffLoadError ? (
              <div className="mt-3 flex items-center justify-between gap-2 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                <span>{staffLoadError}</span>
                <button
                  type="button"
                  onClick={loadStaffOptions}
                  className="font-semibold underline"
                >
                  Retry
                </button>
              </div>
            ) : filteredStaff.length === 0 ? (
              <p className="mt-3 text-xs text-slate-500">
                No eligible active Staff accounts found.
              </p>
            ) : (
              <div className="mt-3 max-h-40 space-y-1.5 overflow-y-auto pr-1">
                {filteredStaff.map((staff) => {
                  const selected = assignedStaff.includes(staff._id);
                  return (
                    <label
                      key={staff._id}
                      className={`flex cursor-pointer items-center justify-between rounded-lg border px-3 py-2 text-xs ${
                        selected
                          ? 'border-indigo-300 bg-indigo-50/70'
                          : 'border-slate-200 bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={isSubmitting || isTerminalCampaign}
                          onChange={() => toggleStaff(staff._id)}
                          className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <div>
                          <p className="font-medium text-slate-900">{staff.name}</p>
                          <p className="text-[11px] text-slate-500">{staff.email}</p>
                        </div>
                      </div>
                      <span className="rounded bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                        Active Staff
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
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
              disabled={isSubmitting || isTerminalCampaign}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSubmitting
                ? 'Saving...'
                : mode === 'edit'
                  ? 'Save Changes'
                  : 'Create Campaign'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
