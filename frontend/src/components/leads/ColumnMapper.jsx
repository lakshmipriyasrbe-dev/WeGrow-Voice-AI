const TARGET_FIELDS = [
  { key: 'student_name', label: 'Student Name', required: true },
  { key: 'mobile_number', label: 'Mobile Number', required: true },
  { key: 'course', label: 'Course', required: false },
  { key: 'qualification', label: 'Qualification', required: false },
  { key: 'language', label: 'Preferred Language', required: false },
  { key: 'enquiry_date', label: 'Enquiry Date', required: false },
];

export default function ColumnMapper({
  detectedHeaders = [],
  mapping = {},
  onChange,
  onApplyMapping,
  isApplying = false,
}) {
  if (!detectedHeaders || detectedHeaders.length === 0) return null;

  const missingRequired = !mapping.student_name || !mapping.mobile_number;

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-slate-900">Column Mapping</h3>
          <p className="text-xs text-slate-500">
            Detected {detectedHeaders.length} column(s) in your file. Adjust mapping if headers
            differ from the standard template.
          </p>
        </div>
        <button
          type="button"
          onClick={onApplyMapping}
          disabled={isApplying || missingRequired}
          className="rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isApplying ? 'Refreshing Preview...' : 'Apply Mapping & Refresh Preview'}
        </button>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {TARGET_FIELDS.map((field) => (
          <div key={field.key}>
            <label
              htmlFor={`map-${field.key}`}
              className="block text-xs font-medium text-slate-700"
            >
              {field.label} {field.required && <span className="text-rose-600">*</span>}
            </label>
            <select
              id={`map-${field.key}`}
              value={mapping[field.key] || ''}
              onChange={(e) => onChange(field.key, e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">{field.required ? '-- Select Column --' : '-- Ignore / Not Mapped --'}</option>
              {detectedHeaders.map((header) => (
                <option key={header} value={header}>
                  {header}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
    </section>
  );
}
