import api, { extractApiErrorMessage } from './api';
import { DEFAULT_CAMPAIGN_TIMEZONE } from '../utils/formatters';

export const REPORT_RANGE_OPTIONS = [
  { value: 'today', label: 'Today (IST)' },
  { value: '7d', label: 'Last 7 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: 'all', label: 'All Time' },
  { value: 'custom', label: 'Custom Date Range' },
];

export const DEFAULT_REPORT_FILTERS = Object.freeze({
  range: '7d',
  dateFrom: '',
  dateTo: '',
  campaignId: '',
  agentId: '',
  includeSimulated: true,
});

export function getTodayIstDateKey(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: DEFAULT_CAMPAIGN_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function formatReportDuration(seconds) {
  if (
    seconds === null ||
    seconds === undefined ||
    seconds === '' ||
    !Number.isFinite(Number(seconds)) ||
    Number(seconds) < 0
  ) {
    return 'N/A';
  }
  const rounded = Math.round(Number(seconds));
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins === 0) {
    return `0m ${secs}s`;
  }
  return `${mins}m ${secs}s`;
}

export function formatInteger(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '—';
  }
  return Number(value).toLocaleString('en-IN');
}

export function formatPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '—';
  }
  return `${Number(value).toFixed(1)}%`;
}

export function formatReportLanguageLabel(lang) {
  if (lang === 'ta') return 'Tamil (ta)';
  if (lang === 'en') return 'English (en)';
  if (lang === 'ta-en') return 'Tanglish (ta-en)';
  if (lang === 'mixed') return 'Mixed (mixed)';
  if (lang === 'unknown' || !lang) return 'Unknown';
  return String(lang);
}

/**
 * Validates custom date filters client-side before issuing an API request.
 */
export function validateReportFilters(filters = {}) {
  if (filters.range === 'custom') {
    if (!filters.dateFrom && !filters.dateTo) {
      return 'Please select at least a start date or end date for a custom date range.';
    }
    if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) {
      return 'Start date (dateFrom) cannot be later than end date (dateTo).';
    }
  }
  return '';
}

/**
 * Builds clean backend-compatible query params for GET /api/reports/overview and /export.
 * Avoids sending conflicting `range` + `dateFrom`/`dateTo` simultaneously.
 */
export function buildReportQueryParams(filters = {}) {
  const params = {};
  const isCustom = filters.range === 'custom' || Boolean(filters.dateFrom || filters.dateTo);

  if (isCustom) {
    if (filters.dateFrom) params.dateFrom = String(filters.dateFrom).trim();
    if (filters.dateTo) params.dateTo = String(filters.dateTo).trim();
  } else {
    params.range = filters.range || '7d';
  }

  if (filters.campaignId && String(filters.campaignId).trim()) {
    params.campaignId = String(filters.campaignId).trim();
  }
  if (filters.agentId && String(filters.agentId).trim()) {
    params.agentId = String(filters.agentId).trim();
  }

  params.includeSimulated = filters.includeSimulated === false ? 'false' : 'true';
  return params;
}

export async function getReportsOverview(filters = {}, { signal } = {}) {
  const params = buildReportQueryParams(filters);
  const response = await api.get('/reports/overview', {
    params,
    signal,
  });
  return response.data;
}

export function parseContentDispositionFilename(headerValue, fallbackFilename) {
  if (!headerValue || typeof headerValue !== 'string') {
    return fallbackFilename;
  }
  const utfMatch = /filename\*=UTF-8''([^;\r\n]+)/i.exec(headerValue);
  const plainMatch = /filename="?([^";\r\n]+)"?/i.exec(headerValue);

  let rawName = '';
  if (utfMatch?.[1]) {
    const encoded = utfMatch[1].trim();
    try {
      rawName = decodeURIComponent(encoded);
    } catch {
      rawName = encoded;
    }
  } else if (plainMatch?.[1]) {
    rawName = plainMatch[1].trim();
  }

  if (!rawName) return fallbackFilename;

  const withoutControls = Array.from(rawName)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('');

  const baseName = withoutControls.split(/[/\\]/).filter(Boolean).pop() || '';
  const sanitized = baseName.replace(/[?%*:|"<>]/g, '_').trim();
  if (!sanitized || sanitized === '.' || sanitized === '..' || /^\.+$/.test(sanitized)) {
    return fallbackFilename;
  }
  return sanitized;
}

async function readBlobAsText(blob) {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  if (typeof blob.arrayBuffer === 'function') {
    const buf = await blob.arrayBuffer();
    return new TextDecoder().decode(buf);
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('Failed to read error blob.'));
      reader.readAsText(blob);
    });
  }
  return '';
}

export async function extractReportExportError(error) {
  const rawData = error?.response?.data;
  let parsedData = rawData;

  if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
    try {
      const text = await readBlobAsText(rawData);
      parsedData = JSON.parse(text);
    } catch {
      parsedData = null;
    }
  } else if (typeof rawData === 'string') {
    try {
      parsedData = JSON.parse(rawData);
    } catch {
      parsedData = null;
    }
  }

  if (parsedData?.code === 'EXPORT_LIMIT_EXCEEDED') {
    return 'The selected report contains more than 5,000 rows. Please narrow your date range or filters and try again.';
  }

  if (Array.isArray(parsedData?.errors) && parsedData.errors.length > 0) {
    const joined = parsedData.errors
      .map((entry) => (typeof entry?.message === 'string' ? entry.message.trim() : ''))
      .filter(Boolean)
      .join(' ');
    if (joined) {
      return joined;
    }
  }

  if (typeof parsedData?.message === 'string' && parsedData.message.trim()) {
    return parsedData.message;
  }

  return extractApiErrorMessage(error, 'Failed to export report. Please try again.');
}

export async function exportReportFile({
  format = 'csv',
  type = 'calls',
  filters = {},
} = {}) {
  const queryParams = {
    format,
    type,
    ...buildReportQueryParams(filters),
  };

  const response = await api.get('/reports/export', {
    params: queryParams,
    responseType: 'blob',
  });

  const fallbackName = `wegrow-${type}-report-${getTodayIstDateKey()}.${format}`;
  const headerDisposition =
    response.headers?.['content-disposition'] || response.headers?.['Content-Disposition'];
  const filename = parseContentDispositionFilename(headerDisposition, fallbackName);

  const blob =
    response.data instanceof Blob ? response.data : new Blob([response.data]);
  const objectUrl = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(objectUrl);

  const rowCountHeader =
    response.headers?.['x-report-row-count'] || response.headers?.['X-Report-Row-Count'];
  const rowCount =
    rowCountHeader !== undefined && rowCountHeader !== null && rowCountHeader !== ''
      ? Number(rowCountHeader)
      : null;

  return { filename, rowCount };
}
