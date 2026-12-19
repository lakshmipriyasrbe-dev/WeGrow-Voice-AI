import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { LEAD_LANGUAGE_OPTIONS, LEAD_STATUS_OPTIONS } from '../../utils/formatters';

function isValidIndianMobileInput(raw) {
  const digits = String(raw || '').trim().replace(/[\s\-().+]/g, '');
  if (!/^\d+$/.test(digits)) return false;
  if (digits.length === 10) return /^[6-9]\d{9}$/.test(digits);
  if (digits.length === 11 && digits.startsWith('0')) return /^[6-9]\d{9}$/.test(digits.slice(1));
  if (digits.length === 12 && digits.startsWith('91')) return /^[6-9]\d{9}$/.test(digits.slice(2));
  return false;
}

const EDITABLE_STATUS_OPTIONS = LEAD_STATUS_OPTIONS.filter((opt) => opt.value !== 'opted_out');

export default function LeadFormModal({
  isOpen,
  mode = 'create',
  initialLead = null,
  isSubmitting = false,
  apiError = '',
  onSubmit,
  onClose,
}) {
  const [studentName, setStudentName] = useState('');
  const [mobileNumber, setMobileNumber] = useState('');
  const [course, setCourse] = useState('');
  const [qualification, setQualification] = useState('');
  const [preferredLanguage, setPreferredLanguage] = useState('unknown');
  const [enquiryDate, setEnquiryDate] = useState('');
  const [status, setStatus] = useState('new');
  const [notes, setNotes] = useState('');
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    if (mode === 'edit' && initialLead) {
      setStudentName(initialLead.studentName || '');
      setMobileNumber(initialLead.normalizedMobile || initialLead.rawMobile || '');
      setCourse(initialLead.course || '');
      setQualification(initialLead.qualification || '');
      setPreferredLanguage(initialLead.preferredLanguage || 'unknown');
      setEnquiryDate(
        initialLead.enquiryDate ? String(initialLead.enquiryDate).slice(0, 10) : ''
      );
      setStatus(initialLead.status || 'new');
      setNotes(initialLead.notes || '');
    } else {
      setStudentName('');
      setMobileNumber('');
      setCourse('');
      setQualification('');
      setPreferredLanguage('unknown');
      setEnquiryDate('');
      setStatus('new');
      setNotes('');
    }
    setValidationError('');
  }, [isOpen, mode, initialLead]);

  if (!isOpen) return null;

  const isOptedOut =
    mode === 'edit' &&
    Boolean(
      initialLead?.doNotCall ||
        initialLead?.status === 'opted_out' ||
        initialLead?.consentStatus === 'opted_out'
    );

  function handleSubmit(e) {
    e.preventDefault();
    setValidationError('');

    const trimmedName = studentName.trim();
    if (!trimmedName) {
      setValidationError('Student name is required.');
      return;
    }
    if (trimmedName.length > 120) {
      setValidationError('Student name must not exceed 120 characters.');
      return;
    }

    if (!isValidIndianMobileInput(mobileNumber)) {
      setValidationError(
        'Please enter a valid 10-digit Indian mobile number starting with 6–9 (optional +91 or 0 prefix).'
      );
      return;
    }

    const payload = {
      studentName: trimmedName,
      mobileNumber: mobileNumber.trim(),
      course: course.trim(),
      qualification: qualification.trim(),
      preferredLanguage,
      enquiryDate: enquiryDate || null,
      notes: notes.trim(),
    };

    if (mode === 'create') {
      // Consent must never be automatically marked as granted
      payload.consentStatus = 'unknown';
    } else if (!isOptedOut) {
      payload.status = status;
    }

    onSubmit(payload);
  }

  const displayError = validationError || apiError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lead-form-title"
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 id="lead-form-title" className="text-lg font-semibold text-slate-900">
              {mode === 'create' ? 'Add Student Lead' : 'Edit Student Lead'}
            </h2>
            <p className="text-xs text-slate-500">
              {mode === 'create'
                ? 'New manual leads initialize with consent status "Unknown".'
                : `Updating ${initialLead?.studentName || 'lead record'}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close lead modal"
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

          {isOptedOut && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
              This lead is marked Do-Not-Call (Opted Out). Status and consent remain protected and
              cannot be reactivated.
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="lead-student-name" className="block text-sm font-medium text-slate-700">
                Student Name *
              </label>
              <input
                id="lead-student-name"
                type="text"
                value={studentName}
                onChange={(e) => setStudentName(e.target.value)}
                placeholder="e.g., Karthik Raja"
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div>
              <label htmlFor="lead-mobile" className="block text-sm font-medium text-slate-700">
                Mobile Number *
              </label>
              <input
                id="lead-mobile"
                type="tel"
                value={mobileNumber}
                onChange={(e) => setMobileNumber(e.target.value)}
                placeholder="9876543210 or +919876543210"
                required
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div>
              <label htmlFor="lead-language" className="block text-sm font-medium text-slate-700">
                Preferred Language
              </label>
              <select
                id="lead-language"
                value={preferredLanguage}
                onChange={(e) => setPreferredLanguage(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
              >
                {LEAD_LANGUAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="lead-course" className="block text-sm font-medium text-slate-700">
                Course
              </label>
              <input
                id="lead-course"
                type="text"
                value={course}
                onChange={(e) => setCourse(e.target.value)}
                placeholder="e.g., Full Stack Development"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div>
              <label htmlFor="lead-qualification" className="block text-sm font-medium text-slate-700">
                Qualification
              </label>
              <input
                id="lead-qualification"
                type="text"
                value={qualification}
                onChange={(e) => setQualification(e.target.value)}
                placeholder="e.g., B.E / B.Sc"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div>
              <label htmlFor="lead-enquiry-date" className="block text-sm font-medium text-slate-700">
                Enquiry Date
              </label>
              <input
                id="lead-enquiry-date"
                type="date"
                value={enquiryDate}
                onChange={(e) => setEnquiryDate(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            {mode === 'edit' && !isOptedOut && (
              <div>
                <label htmlFor="lead-status" className="block text-sm font-medium text-slate-700">
                  Lead Status
                </label>
                <select
                  id="lead-status"
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
                >
                  {EDITABLE_STATUS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="sm:col-span-2">
              <label htmlFor="lead-notes" className="block text-sm font-medium text-slate-700">
                Notes
              </label>
              <textarea
                id="lead-notes"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                maxLength={1000}
                placeholder="Admission notes or student preference details..."
                className="mt-1 w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>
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
              {isSubmitting ? 'Saving...' : mode === 'create' ? 'Save Lead' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
