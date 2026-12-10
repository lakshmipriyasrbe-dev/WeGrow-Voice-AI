import api from './api';

export async function getDashboardOverview(range = '7d') {
  const response = await api.get('/dashboard/overview', {
    params: { range },
  });
  return response.data;
}
