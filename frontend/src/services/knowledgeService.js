import api from './api';

export async function listKnowledgeSeries(params = {}) {
  const response = await api.get('/knowledge/series', { params });
  return response.data;
}

export async function getKnowledgeSeries(seriesId) {
  const response = await api.get(`/knowledge/series/${seriesId}`);
  return response.data;
}

export async function createKnowledgeSeries(payload) {
  const response = await api.post('/knowledge/series', payload);
  return response.data;
}

export async function createKnowledgeRevision(seriesId, payload) {
  const response = await api.post(`/knowledge/series/${seriesId}/revisions`, payload);
  return response.data;
}

export async function recoverKnowledgeSeries(seriesId) {
  const response = await api.post(`/knowledge/series/${seriesId}/recover`, {});
  return response.data;
}

export async function listKnowledgeVersions(params = {}) {
  const response = await api.get('/knowledge', { params });
  return response.data;
}

export async function getKnowledgeVersion(knowledgeId) {
  const response = await api.get(`/knowledge/${knowledgeId}`);
  return response.data;
}

export async function updateKnowledgeDraft(knowledgeId, payload) {
  const response = await api.patch(`/knowledge/${knowledgeId}`, payload);
  return response.data;
}

export async function approveKnowledgeVersion(knowledgeId, payload) {
  const response = await api.post(`/knowledge/${knowledgeId}/approve`, payload);
  return response.data;
}

export async function archiveKnowledgeVersion(knowledgeId, payload) {
  const response = await api.post(`/knowledge/${knowledgeId}/archive`, payload);
  return response.data;
}

export async function recoverKnowledgeVersion(knowledgeId) {
  const response = await api.post(`/knowledge/${knowledgeId}/recover`, {});
  return response.data;
}
