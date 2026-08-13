import { get } from './client.js';

export function getUsers() {
    return get('/admin/users');
}

export function getLlmStats() {
    return get('/admin/llm-stats');
}

export function getUserChats(userId, page = 1, pageSize = 50) {
    return get(`/admin/users/${encodeURIComponent(userId)}/chats?page=${page}&pageSize=${pageSize}`);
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
