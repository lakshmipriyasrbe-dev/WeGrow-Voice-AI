import api from './api';

export async function listAgents(params = {}) {
  const response = await api.get('/agents', { params });
  return response.data;
}

export async function getAgent(agentId) {
  const response = await api.get(`/agents/${agentId}`);
  return response.data;
}

export async function createAgent(payload) {
  const response = await api.post('/agents', payload);
  return response.data;
}

export async function updateAgent(agentId, payload) {
  const response = await api.patch(`/agents/${agentId}`, payload);
  return response.data;
}

export async function activateAgent(agentId, payload) {
  const response = await api.post(`/agents/${agentId}/activate`, payload);
  return response.data;
}

export async function deactivateAgent(agentId, payload) {
  const response = await api.post(`/agents/${agentId}/deactivate`, payload);
  return response.data;
}

export async function archiveAgent(agentId, payload) {
  const response = await api.post(`/agents/${agentId}/archive`, payload);
  return response.data;
}

export async function recoverAgent(agentId) {
  const response = await api.post(`/agents/${agentId}/recover`, {});
  return response.data;
}

export async function getAgentVersions(agentId, params = {}) {
  const response = await api.get(`/agents/${agentId}/versions`, { params });
  return response.data;
}

export async function runAgentTestPreview(agentId, payload) {
  const response = await api.post(`/agents/${agentId}/test-preview`, payload);
  return response.data;
}
