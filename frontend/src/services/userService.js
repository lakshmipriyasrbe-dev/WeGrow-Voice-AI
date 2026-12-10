import api from './api';

export async function listUsers(params = {}) {
  const response = await api.get('/users', { params });
  return response.data;
}

export async function createUser(payload) {
  const response = await api.post('/users', payload);
  return response.data;
}

export async function updateUser(userId, payload) {
  const response = await api.patch(`/users/${userId}`, payload);
  return response.data;
}
