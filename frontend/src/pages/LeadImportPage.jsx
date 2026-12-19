import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  RefreshCw,
  Upload,
} from 'lucide-react';
import {
  confirmLeadImport,
  downloadTemplate,
  listLeadUploads,
  previewLeadImport,
} from '../services/leadService';
import { extractApiErrorMessage } from '../services/api';
import { formatDateTime, formatFileSize } from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import ColumnMapper from '../components/leads/ColumnMapper';
import ImportPreviewTable from '../components/leads/ImportPreviewTable';

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTS = ['.xlsx', '.csv'];

function createClientIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `wg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const UPLOAD_STATUS_BADGE = {
  previewed: { label: 'Previewed', variant: 'info' },
  confirming: { label: 'Confirming', variant: 'warning' },
  confirmed: { label: 'Confirmed', variant: 'success' },
  failed: { label: 'Failed', variant: 'danger' },
  expired: { label: 'Expired', variant: 'neutral' },
  cancelled: { label: 'Cancelled', variant: 'neutral' },
};

export default function LeadImportPage() {
  const [stage, setStage] = useState(1);

  // Stage 1 state
  const [selectedFile, setSelectedFile] = useState(null);
  const [isDownloadingTemplate, setIsDownloadingTemplate] = useState('');
  const [isUploadingPreview, setIsUploadingPreview] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);

  // Stage 2 state
  const [previewData, setPreviewData] = useState(null);
  const [columnMapping, setColumnMapping] = useState({});

  // Stage 3 state
  const [duplicatePolicy, setDuplicatePolicy] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [confirmState, setConfirmState] = useState('idle'); // idle | confirming | failed | expired | confirmed
  const [confirmResult, setConfirmResult] = useState(null);

  const [errorMessage, setErrorMessage] = useState('');
  const [uploadHistory, setUploadHistory] = useState([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);

  const loadHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    try {
      const data = await listLeadUploads({ page: 1, limit: 10 });
      setUploadHistory(data.items || []);
    } catch {
      // History panel failure should not block the import wizard
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  function handleResetWizard() {
    setStage(1);
    setSelectedFile(null);
    setUploadProgress(0);
    setPreviewData(null);
    setColumnMapping({});
    setDuplicatePolicy('');
    setIdempotencyKey('');
    setConfirmState('idle');
    setConfirmResult(null);
    setErrorMessage('');
  }

  function handleFileSelected(file) {
    setErrorMessage('');
    if (!file) {
      setSelectedFile(null);
      return;
    }

    const lowerName = file.name.toLowerCase();
    const hasAllowedExt = ALLOWED_EXTS.some((ext) => lowerName.endsWith(ext));
    if (!hasAllowedExt) {
      setSelectedFile(null);
      setErrorMessage('Invalid file type. Please select an .xlsx or .csv file.');
      return;
    }

    if (file.size === 0) {
      setSelectedFile(null);
      setErrorMessage('The selected file is empty.');
      return;
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      setSelectedFile(null);
      setErrorMessage('File size exceeds the 10 MB maximum upload limit.');
      return;
    }

    setSelectedFile(file);
  }

  async function handleDownloadTemplate(format) {
    setErrorMessage('');
    setIsDownloadingTemplate(format);
    try {
      await downloadTemplate(format);
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, `Failed to download ${format.toUpperCase()} template.`));
    } finally {
      setIsDownloadingTemplate('');
    }
  }

  async function runPreview(customMapping = null) {
    if (!selectedFile) {
      setErrorMessage('Please choose an .xlsx or .csv file first.');
      return;
    }

    setErrorMessage('');
    setIsUploadingPreview(true);
    setUploadProgress(0);

    try {
      const data = await previewLeadImport(selectedFile, customMapping, (pct) => {
        setUploadProgress(pct);
      });
      setPreviewData(data);
      setColumnMapping(data.columnMapping || data.suggestedMapping || {});
      setDuplicatePolicy(data.summary?.duplicateInDbRows > 0 ? '' : 'skip');
      setIdempotencyKey(createClientIdempotencyKey());
      setConfirmState('idle');
      setConfirmResult(null);
      setStage(2);
      await loadHistory();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to generate import preview.'));
    } finally {
      setIsUploadingPreview(false);
    }
  }

  function handleMappingChange(targetField, sourceHeader) {
    setColumnMapping((prev) => ({
      ...prev,
      [targetField]: sourceHeader,
    }));
  }

  async function handleConfirmSubmit() {
    if (!previewData?.uploadFileId) return;
    if (!duplicatePolicy) {
      setErrorMessage('Please select whether to Skip duplicates or Update existing records.');
      return;
    }

    setErrorMessage('');
    setConfirmState('confirming');

    try {
      const result = await confirmLeadImport({
        uploadFileId: previewData.uploadFileId,
        duplicatePolicy,
        idempotencyKey,
      });
      setConfirmResult(result);
      setConfirmState('confirmed');
      await loadHistory();
    } catch (err) {
      const status = err?.response?.status;
      if (status === 410) {
        setConfirmState('expired');
      } else {
        setConfirmState('failed');
      }
      setErrorMessage(extractApiErrorMessage(err, 'Lead import confirmation failed.'));
      await loadHistory();
    }
  }

  const summary = previewData?.summary || {};
  const hasDbDuplicates = (summary.duplicateInDbRows || 0) > 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Link
              to="/leads"
              className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-700"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Leads
            </Link>
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Import Student Leads
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Guided Excel &amp; CSV upload with column mapping, duplicate preview, and explicit consent
            protection.
          </p>
        </div>
      </div>

      {/* Stage Stepper */}
      <ol className="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-label="Import Stages">
        {[
          { step: 1, title: '1. Upload & Templates' },
          { step: 2, title: '2. Mapping & Preview' },
          { step: 3, title: '3. Duplicate Policy & Confirm' },
        ].map((item) => {
          const active = stage === item.step;
          const completed = stage > item.step || confirmState === 'confirmed';
          return (
            <li
              key={item.step}
              className={`rounded-xl border px-4 py-3 text-sm font-medium ${
                active
                  ? 'border-indigo-600 bg-indigo-50/70 text-indigo-900'
                  : completed
                    ? 'border-emerald-200 bg-emerald-50/60 text-emerald-800'
                    : 'border-slate-200 bg-white text-slate-500'
              }`}
            >
              {item.title}
            </li>
          );
        })}
      </ol>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {errorMessage}
        </div>
      )}

      {/* STAGE 1: UPLOAD & TEMPLATES */}
      {stage === 1 && (
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs space-y-6">
          <div className="flex flex-col gap-3 border-b border-slate-200 pb-5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Sample Templates</h2>
              <p className="text-xs text-slate-500">
                Download a formatted template with required columns (<code>student_name</code>,{' '}
                <code>mobile_number</code>) and optional columns.
              </p>
            </div>
            <div className="flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => handleDownloadTemplate('xlsx')}
                disabled={Boolean(isDownloadingTemplate)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5 text-indigo-600" />
                {isDownloadingTemplate === 'xlsx' ? 'Downloading...' : 'Download XLSX Template'}
              </button>
              <button
                type="button"
                onClick={() => handleDownloadTemplate('csv')}
                disabled={Boolean(isDownloadingTemplate)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5 text-indigo-600" />
                {isDownloadingTemplate === 'csv' ? 'Downloading...' : 'Download CSV Template'}
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="lead-upload-input"
              className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-8 text-center transition-colors hover:border-indigo-400 hover:bg-indigo-50/30"
            >
              <Upload className="h-8 w-8 text-indigo-600" />
              <p className="mt-3 text-sm font-semibold text-slate-900">
                Select an Excel (.xlsx) or CSV (.csv) file
              </p>
              <p className="mt-1 text-xs text-slate-500">Maximum file size: 10 MB</p>
              <input
                id="lead-upload-input"
                type="file"
                accept=".xlsx,.csv"
                onChange={(e) => handleFileSelected(e.target.files?.[0] || null)}
                className="sr-only"
              />
            </label>

            {selectedFile && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
                <div className="flex items-center gap-3">
                  <FileSpreadsheet className="h-5 w-5 text-indigo-600" />
                  <div>
                    <p className="text-sm font-medium text-slate-900">{selectedFile.name}</p>
                    <p className="text-xs text-slate-500">{formatFileSize(selectedFile.size)}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => runPreview(null)}
                  disabled={isUploadingPreview}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {isUploadingPreview ? 'Validating & Generating Preview...' : 'Upload & Preview'}
                </button>
              </div>
            )}

            {isUploadingPreview && (
              <div className="mt-4 space-y-1.5">
                <div className="flex justify-between text-xs text-slate-600">
                  <span>Uploading &amp; validating rows...</span>
                  <span>{uploadProgress}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className="h-full bg-indigo-600 transition-all"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* STAGE 2: COLUMN MAPPING & PREVIEW */}
      {stage === 2 && previewData && (
        <div className="space-y-5">
          <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-xs font-medium text-indigo-900">
            Preview generated for <strong>{previewData.originalName}</strong>. No student records have
            been created or modified yet. Preview expires at {formatDateTime(previewData.expiresAt)}.
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <p className="text-xs text-slate-500">Total Rows</p>
              <p className="mt-1 text-2xl font-semibold text-slate-900">{summary.totalRows ?? 0}</p>
            </div>
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4">
              <p className="text-xs text-emerald-700">Valid New</p>
              <p className="mt-1 text-2xl font-semibold text-emerald-900">
                {summary.validNewRows ?? 0}
              </p>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-4">
              <p className="text-xs text-amber-800">DB Duplicates</p>
              <p className="mt-1 text-2xl font-semibold text-amber-900">
                {summary.duplicateInDbRows ?? 0}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
              <p className="text-xs text-slate-600">In-File Duplicates</p>
              <p className="mt-1 text-2xl font-semibold text-slate-800">
                {summary.duplicateInFileRows ?? 0}
              </p>
            </div>
            <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-4">
              <p className="text-xs text-rose-700">Invalid Rows</p>
              <p className="mt-1 text-2xl font-semibold text-rose-900">
                {summary.invalidRows ?? 0}
              </p>
            </div>
          </div>

          <ColumnMapper
            detectedHeaders={previewData.detectedHeaders}
            mapping={columnMapping}
            onChange={handleMappingChange}
            onApplyMapping={() => runPreview(columnMapping)}
            isApplying={isUploadingPreview}
          />

          <ImportPreviewTable previewRows={previewData.previewRows} summary={summary} />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleResetWizard}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Upload Different File
            </button>
            <button
              type="button"
              onClick={() => {
                setErrorMessage('');
                setStage(3);
              }}
              disabled={(summary.validNewRows ?? 0) === 0 && (summary.duplicateInDbRows ?? 0) === 0}
              className="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Continue to Confirmation
            </button>
          </div>
        </div>
      )}

      {/* STAGE 3: CONFIRMATION & SUMMARY */}
      {stage === 3 && previewData && (
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs space-y-6">
          {confirmState === 'confirmed' && confirmResult ? (
            <div className="space-y-5">
              <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-900">
                <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
                <div>
                  <h2 className="text-base font-semibold">
                    {confirmResult.idempotentReplay
                      ? 'Import Already Confirmed (Idempotent Replay)'
                      : 'Lead Import Completed Successfully'}
                  </h2>
                  <p className="mt-1 text-xs text-emerald-800">
                    All imported leads were initialized with consent status &ldquo;Unknown&rdquo;.
                  </p>
                </div>
              </div>

              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                <div className="rounded-lg bg-slate-50 p-3">
                  <dt className="text-xs text-slate-500">Processed</dt>
                  <dd className="mt-1 text-xl font-semibold text-slate-900">
                    {confirmResult.summary?.processedRows ?? 0}
                  </dd>
                </div>
                <div className="rounded-lg bg-emerald-50 p-3">
                  <dt className="text-xs text-emerald-700">Created</dt>
                  <dd className="mt-1 text-xl font-semibold text-emerald-900">
                    {confirmResult.summary?.createdRows ?? 0}
                  </dd>
                </div>
                <div className="rounded-lg bg-indigo-50 p-3">
                  <dt className="text-xs text-indigo-700">Updated</dt>
                  <dd className="mt-1 text-xl font-semibold text-indigo-900">
                    {confirmResult.summary?.updatedRows ?? 0}
                  </dd>
                </div>
                <div className="rounded-lg bg-slate-50 p-3">
                  <dt className="text-xs text-slate-500">Skipped</dt>
                  <dd className="mt-1 text-xl font-semibold text-slate-800">
                    {confirmResult.summary?.skippedRows ?? 0}
                  </dd>
                </div>
                <div className="rounded-lg bg-amber-50 p-3">
                  <dt className="text-xs text-amber-800">Opt-Outs Protected</dt>
                  <dd className="mt-1 text-xl font-semibold text-amber-900">
                    {confirmResult.summary?.protectedOptOutRows ?? 0}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap gap-3">
                <Link
                  to="/leads"
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
                >
                  View Student Leads
                </Link>
                <button
                  type="button"
                  onClick={handleResetWizard}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Import Another File
                </button>
              </div>
            </div>
          ) : confirmState === 'expired' ? (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">
                <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600" />
                <div>
                  <h2 className="text-base font-semibold">Import Preview Expired</h2>
                  <p className="mt-1 text-xs">
                    This preview expired before confirmation and its temporary file was cleaned up.
                    Please upload the file again.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleResetWizard}
                className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
              >
                Start New Upload
              </button>
            </div>
          ) : (
            <>
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Confirm Lead Import</h2>
                <p className="mt-1 text-xs text-slate-500">
                  Review your duplicate handling policy and confirm to write leads to MongoDB.
                </p>
              </div>

              <div className="space-y-3">
                <p className="text-sm font-medium text-slate-800">
                  Duplicate Handling Policy{' '}
                  {hasDbDuplicates && (
                    <span className="text-xs font-normal text-amber-700">
                      ({summary.duplicateInDbRows} existing DB duplicate(s) found — choose an action)
                    </span>
                  )}
                </p>

                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 p-4 hover:bg-slate-50">
                  <input
                    type="radio"
                    name="duplicatePolicy"
                    value="skip"
                    checked={duplicatePolicy === 'skip'}
                    onChange={() => setDuplicatePolicy('skip')}
                    className="mt-1 h-4 w-4 border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <div>
                    <span className="block text-sm font-semibold text-slate-900">
                      Skip duplicates (Recommended)
                    </span>
                    <span className="text-xs text-slate-500">
                      Only create new leads. Existing records in MongoDB remain untouched.
                    </span>
                  </div>
                </label>

                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 p-4 hover:bg-slate-50">
                  <input
                    type="radio"
                    name="duplicatePolicy"
                    value="update"
                    checked={duplicatePolicy === 'update'}
                    onChange={() => setDuplicatePolicy('update')}
                    className="mt-1 h-4 w-4 border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <div>
                    <span className="block text-sm font-semibold text-slate-900">
                      Update existing records
                    </span>
                    <span className="text-xs text-slate-500">
                      Update name, course, qualification, language, and enquiry date for matching
                      leads. Opted-out (Do-Not-Call) leads are strictly protected and never
                      reactivated.
                    </span>
                  </div>
                </label>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700">
                <p className="font-semibold text-slate-900">Confirmation Summary</p>
                <ul className="mt-2 space-y-1">
                  <li>• New leads to create: {summary.validNewRows ?? 0}</li>
                  <li>
                    • Existing DB duplicates ({duplicatePolicy || 'not yet chosen'}):{' '}
                    {summary.duplicateInDbRows ?? 0}
                  </li>
                  <li>
                    • Invalid / in-file duplicate rows to skip:{' '}
                    {(summary.invalidRows ?? 0) + (summary.duplicateInFileRows ?? 0)}
                  </li>
                  <li>• Default consent status for new leads: Unknown</li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={() => setStage(2)}
                  disabled={confirmState === 'confirming'}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  Back to Preview
                </button>

                <button
                  type="button"
                  onClick={handleConfirmSubmit}
                  disabled={confirmState === 'confirming' || !duplicatePolicy}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {confirmState === 'failed' && <RefreshCw className="h-4 w-4" />}
                  <span>
                    {confirmState === 'confirming'
                      ? 'Confirming Import...'
                      : confirmState === 'failed'
                        ? 'Retry Confirmation'
                        : 'Confirm Lead Import'}
                  </span>
                </button>
              </div>
            </>
          )}
        </section>
      )}

      {/* Upload History */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Recent Import History</h2>
            <p className="text-xs text-slate-500">Latest spreadsheet uploads and outcomes</p>
          </div>
          <button
            type="button"
            onClick={loadHistory}
            disabled={isLoadingHistory}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
          >
            {isLoadingHistory ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>

        {uploadHistory.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500">No uploads recorded yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">File</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Summary</th>
                  <th className="px-4 py-3">Uploaded By</th>
                  <th className="px-4 py-3">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {uploadHistory.map((item) => {
                  const badge = UPLOAD_STATUS_BADGE[item.status] || {
                    label: item.status,
                    variant: 'neutral',
                  };
                  return (
                    <tr key={item._id}>
                      <td className="px-4 py-3 font-medium text-slate-900">
                        {item.originalName}
                        <span className="ml-1.5 uppercase text-slate-400">({item.fileType})</span>
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge variant={badge.variant}>{badge.label}</StatusBadge>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {item.summary?.createdRows ?? 0} created, {item.summary?.updatedRows ?? 0}{' '}
                        updated, {item.summary?.skippedRows ?? 0} skipped
                        {item.lastError?.message ? (
                          <p className="mt-0.5 text-rose-600">{item.lastError.message}</p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {item.uploadedBy?.name || item.uploadedBy?.email || '—'}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-slate-500">
                        {formatDateTime(item.createdAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
