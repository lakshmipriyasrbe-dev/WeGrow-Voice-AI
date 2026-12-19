import axios from 'axios';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api';
const MUTATING_METHODS = new Set(['post', 'put', 'patch', 'delete']);

// Stored strictly in memory (never localStorage or sessionStorage)
let inMemoryCsrfToken = null;
let csrfFetchPromise = null;
let sessionExpiredHandler = null;

export function setCsrfToken(token) {
  inMemoryCsrfToken = token || null;
}

export function getCsrfTokenValue() {
  return inMemoryCsrfToken;
}

export function clearCsrfToken() {
  inMemoryCsrfToken = null;
}

export function registerSessionExpiredHandler(handler) {
  sessionExpiredHandler = handler;
}

const api = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

export async function fetchCsrfToken() {
  if (!csrfFetchPromise) {
    csrfFetchPromise = api
      .get('/auth/csrf-token')
      .then((res) => {
        const token = res.data?.csrfToken || null;
        setCsrfToken(token);
        return token;
      })
      .finally(() => {
        csrfFetchPromise = null;
      });
  }
  return csrfFetchPromise;
}

api.interceptors.request.use(async (config) => {
  const method = (config.method || 'get').toLowerCase();
  config.headers = config.headers || {};

  // Allow the browser to set the multipart boundary for FormData uploads
  if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
    if (typeof config.headers.delete === 'function') {
      config.headers.delete('Content-Type');
    } else {
      delete config.headers['Content-Type'];
      delete config.headers['content-type'];
    }
  }

  if (MUTATING_METHODS.has(method)) {
    let token = inMemoryCsrfToken;
    if (!token) {
      token = await fetchCsrfToken();
    }
    if (token) {
      config.headers['X-CSRF-Token'] = token;
    }
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error?.response?.status;
    const requestUrl = error?.config?.url || '';
    const isAuthBootstrapOrLogin =
      requestUrl.includes('/auth/login') ||
      requestUrl.includes('/auth/me') ||
      requestUrl.includes('/auth/csrf-token');

    if (status === 401 && !isAuthBootstrapOrLogin && typeof sessionExpiredHandler === 'function') {
      clearCsrfToken();
      sessionExpiredHandler();
    }

    return Promise.reject(error);
  }
);

export function extractApiErrorMessage(error, fallback = 'Something went wrong. Please try again.') {
  const data = error?.response?.data;
  if (Array.isArray(data?.errors) && data.errors.length > 0) {
    return data.errors.map((e) => e.message).join(' ');
  }
  if (typeof data?.message === 'string' && data.message.trim()) {
    return data.message;
  }
  if (typeof error?.message === 'string' && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export default api;
