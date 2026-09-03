import { get, patch, post } from './client.js';

const BASE_URL = import.meta.env.VITE_API_BASE || '/dev-api';

export function getUsers() {
    return get('/admin/users');
}

export function getLlmStats() {
    return get('/admin/llm-stats');
}

export function getUserChats(userId, page = 1, pageSize = 50) {
    return get(
        `/admin/users/${encodeURIComponent(userId)}/chats?page=${page}&pageSize=${pageSize}`
    );
}

function queryString(params) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
            query.set(key, String(value));
        }
    }
    const value = query.toString();
    return value ? `?${value}` : '';
}

export function getUserDailyQuestions(userId, filters = {}) {
    return get(
        `/admin/users/${encodeURIComponent(userId)}/daily-questions${queryString(filters)}`
    );
}

export function getUserScaleSessions(userId, filters = {}) {
    return get(
        `/admin/users/${encodeURIComponent(userId)}/scale-sessions${queryString(filters)}`
    );
}

export function getScales() {
    return get('/admin/scales');
}

export const getApplications = (state = '') =>
    get(`/admin/applications${queryString({ state })}`);
export const approveApplication = (applicationId) =>
    post(
        `/admin/applications/${encodeURIComponent(applicationId)}/approve`,
        {}
    );
export const rejectApplication = (applicationId, reason) =>
    post(`/admin/applications/${encodeURIComponent(applicationId)}/reject`, {
        reason,
    });
export const getOrganizations = () => get('/admin/organizations');
export const createOrganization = (organization) =>
    post('/admin/organizations', organization);
export const rotateJoinCode = (organizationId) =>
    post(
        `/admin/organizations/${encodeURIComponent(organizationId)}/rotate-join-code`,
        {}
    );
export const assignUserOrganization = (userId, organizationId) =>
    patch(`/admin/users/${encodeURIComponent(userId)}/organization`, {
        organizationId,
    });
export const bulkAssignUserOrganizations = (assignments) =>
    post('/admin/users/organization-assignments', { assignments });
export const getAuditLog = (filters = {}) =>
    get(`/admin/audit-log${queryString(filters)}`);

function filenameFromDisposition(disposition, fallback) {
    if (!disposition) return fallback;
    const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    if (encoded) return decodeURIComponent(encoded);
    return disposition.match(/filename="([^"]+)"/i)?.[1] || fallback;
}

async function download(path, { method = 'GET', body, fallbackFilename }) {
    const token = localStorage.getItem('mindecho_token');
    const response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });

    if (!response.ok) {
        const errorBody = await response.text();
        let message = `Request failed: ${response.status}`;
        try {
            message = JSON.parse(errorBody).message || message;
        } catch {
            if (errorBody) message = errorBody;
        }
        if (response.status === 401) {
            localStorage.removeItem('mindecho_token');
            window.location.hash = '#/login';
        }
        throw new Error(message);
    }

    const blob = await response.blob();
    const filename = filenameFromDisposition(
        response.headers.get('Content-Disposition'),
        fallbackFilename
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function downloadUserMetrics(userId, filters = {}) {
    return download(
        `/admin/users/${encodeURIComponent(userId)}/metrics/export.xlsx${queryString(filters)}`,
        { fallbackFilename: `metrics_${userId}.xlsx` }
    );
}

export function downloadMetricsBatch(userIds, filters = {}) {
    return download('/admin/export/metrics.xlsx', {
        method: 'POST',
        body: { userIds, ...filters },
        fallbackFilename: 'metrics_batch.xlsx',
    });
}

export function downloadSessionTranscript(sessionId) {
    return download(
        `/admin/sessions/${encodeURIComponent(sessionId)}/export.txt`,
        { fallbackFilename: `${sessionId}.txt` }
    );
}

export function downloadSessionsArchive(userId, sessionIds) {
    return download('/admin/export/sessions', {
        method: 'POST',
        body: { userId, sessionIds },
        fallbackFilename: `sessions_${userId}.zip`,
    });
}
