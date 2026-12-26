import api, { clearCsrfToken, fetchCsrfToken, setCsrfToken } from './api';

export async function initializeCsrf() {
  return fetchCsrfToken();
}

export async function login({ email, password }) {
  await fetchCsrfToken();
  const response = await api.post('/auth/login', { email, password });
  if (response.data?.csrfToken) {
    setCsrfToken(response.data.csrfToken);
  }
  return response.data;
}

export async function logout() {
  try {
    await api.post('/auth/logout');
  } catch (err) {
    if (err?.response?.status === 401 || err?.response?.status === 403) {
      clearCsrfToken();
    }
    throw err;
  }

  clearCsrfToken();
  try {
    await fetchCsrfToken();
  } catch {
    // Ignore network errors while resetting pre-login CSRF token after logout
  }
}

export async function getCurrentUser() {
  const response = await api.get('/auth/me');
  return response.data?.user || null;
}
