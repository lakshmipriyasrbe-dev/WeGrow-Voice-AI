import api from './api';

export async function listLeads(params = {}) {
  const response = await api.get('/leads', { params });
  return response.data;
}

export async function getLead(leadId) {
  const response = await api.get(`/leads/${leadId}`);
  return response.data?.lead || null;
}

export async function createLead(payload) {
  const response = await api.post('/leads', payload);
  return response.data;
}

export async function updateLead(leadId, payload) {
  const response = await api.patch(`/leads/${leadId}`, payload);
  return response.data;
}

export async function markLeadOptOut(leadId, reason = '') {
  const response = await api.post(`/leads/${leadId}/opt-out`, reason ? { reason } : {});
  return response.data;
}

export async function downloadTemplate(format = 'xlsx') {
  const response = await api.get('/leads/template', {
    params: { format },
    responseType: 'blob',
  });
  const filename = format === 'csv' ? 'wegrow-leads-template.csv' : 'wegrow-leads-template.xlsx';
  const url = window.URL.createObjectURL(new Blob([response.data]));
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(url);
  return filename;
}

export async function previewLeadImport(file, columnMapping = null, onUploadProgress = null) {
  const formData = new FormData();
  formData.append('file', file);
  if (columnMapping && Object.keys(columnMapping).length > 0) {
    formData.append('columnMapping', JSON.stringify(columnMapping));
  }

  const response = await api.post('/leads/import/preview', formData, {
    onUploadProgress: (progressEvent) => {
      if (typeof onUploadProgress === 'function' && progressEvent.total) {
        const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total);
        onUploadProgress(Math.min(100, Math.max(0, percent)));
      }
    },
  });
  return response.data;
}

export async function confirmLeadImport({ uploadFileId, duplicatePolicy, idempotencyKey }) {
  const headers = {};
  if (idempotencyKey) {
    headers['X-Idempotency-Key'] = idempotencyKey;
  }
  const response = await api.post(
    '/leads/import/confirm',
    { uploadFileId, duplicatePolicy, idempotencyKey },
    { headers }
  );
  return response.data;
}

export async function listLeadUploads(params = {}) {
  const response = await api.get('/leads/uploads', { params });
  return response.data;
}
