import api from './api';

export async function listCampaigns(params = {}) {
  const response = await api.get('/campaigns', { params });
  return response.data;
}

export async function getCampaign(campaignId) {
  const response = await api.get(`/campaigns/${campaignId}`);
  return response.data;
}

export async function getCampaignStaffOptions() {
  const response = await api.get('/campaigns/staff-options');
  return response.data?.items || [];
}

export async function createCampaign(payload) {
  const response = await api.post('/campaigns', payload);
  return response.data;
}

export async function updateCampaign(campaignId, payload) {
  const response = await api.patch(`/campaigns/${campaignId}`, payload);
  return response.data;
}

export async function activateCampaign(campaignId, confirmEmpty = false) {
  const response = await api.post(`/campaigns/${campaignId}/activate`, { confirmEmpty });
  return response.data;
}

export async function pauseCampaign(campaignId) {
  const response = await api.post(`/campaigns/${campaignId}/pause`);
  return response.data;
}

export async function resumeCampaign(campaignId) {
  const response = await api.post(`/campaigns/${campaignId}/resume`);
  return response.data;
}

export async function completeCampaign(campaignId) {
  const response = await api.post(`/campaigns/${campaignId}/complete`);
  return response.data;
}

export async function cancelCampaign(campaignId, reason = '') {
  const response = await api.post(
    `/campaigns/${campaignId}/cancel`,
    reason ? { reason } : {}
  );
  return response.data;
}

export async function listCampaignLeads(campaignId, params = {}) {
  const response = await api.get(`/campaigns/${campaignId}/leads`, { params });
  return response.data;
}

export async function previewCampaignLeadSelection(campaignId, payload) {
  const response = await api.post(`/campaigns/${campaignId}/leads/preview`, payload);
  return response.data;
}

export async function addCampaignLeads(campaignId, payload) {
  const response = await api.post(`/campaigns/${campaignId}/leads`, payload);
  return response.data;
}

export async function removeCampaignLead(campaignId, leadId) {
  const response = await api.delete(`/campaigns/${campaignId}/leads/${leadId}`);
  return response.data;
}
