import { clearDrafts } from '../state/cases.js';
import { apiError } from '../utils/apiError.js';
const BASE_URL = import.meta.env.VITE_API_BASE || '/api';
export const STORAGE_PREFIX = 'mindecho_admin_';
export const ACCESS_TOKEN_KEY = `${STORAGE_PREFIX}access_token`;
export const REFRESH_TOKEN_KEY = `${STORAGE_PREFIX}refresh_token`;

const tokenExpiry = (token) => {
    try {
        return Number(JSON.parse(atob(token.split('.')[1])).exp) * 1000;
    } catch {
        return 0;
    }
};

export function clearSession() {
    clearDrafts();
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
}

export function hasSession() {
    return Boolean(localStorage.getItem(REFRESH_TOKEN_KEY));
}

async function refreshAccessToken() {
    const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
    if (!refreshToken) throw new Error('No refresh token');
    const response = await fetch(`${BASE_URL}/staff-auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
    });
    if (!response.ok) throw new Error('Session expired');
    const data = await response.json();
    localStorage.setItem(ACCESS_TOKEN_KEY, data.accessToken);
    return data.accessToken;
}

async function validAccessToken() {
    const token = localStorage.getItem(ACCESS_TOKEN_KEY);
    if (token && tokenExpiry(token) > Date.now() + 60_000) return token;
    try {
        return await refreshAccessToken();
    } catch (error) {
        clearSession();
        window.location.hash = '#/login';
        throw error;
    }
}

export async function login(email, password) {
    clearDrafts();
    const response = await fetch(`${BASE_URL}/staff-auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || 'Login failed');
    localStorage.setItem(ACCESS_TOKEN_KEY, data.accessToken);
    localStorage.setItem(REFRESH_TOKEN_KEY, data.refreshToken);
    return data.staff;
}

export async function publicRequest(path, options = {}) {
    const response = await fetch(`${BASE_URL}${path}`, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...options.headers },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
        throw apiError(response.status, data, response.headers.get('content-type') || '');
    return data;
}

export async function request(path, options = {}, retried = false) {
    const token = await validAccessToken();
    const response = await fetch(`${BASE_URL}${path}`, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            ...options.headers,
        },
    });
    if (response.status === 401 && !retried) {
        localStorage.removeItem(ACCESS_TOKEN_KEY);
        return request(path, options, true);
    }
    if (response.status === 401) {
        clearSession();
        window.location.hash = '#/login';
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
        throw apiError(response.status, data, response.headers.get('content-type') || '');
    return data;
}

export async function download(path, retried = false) {
    const token = await validAccessToken();
    const response = await fetch(`${BASE_URL}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 401 && !retried) {
        localStorage.removeItem(ACCESS_TOKEN_KEY);
        return download(path, true);
    }
    if (response.status === 401) {
        clearSession();
        window.location.hash = '#/login';
    }
    if (!response.ok) throw new Error(`Export failed: ${response.status}`);
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const filename =
        disposition.match(/filename="([^"]+)"/)?.[1] || 'metrics.xlsx';
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
}
