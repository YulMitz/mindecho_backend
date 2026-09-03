import { download, publicRequest, request } from './client.js';

const query = (filters = {}) => {
    const values = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
        if (value !== '' && value != null) values.set(key, value);
    });
    return values.toString() ? `?${values}` : '';
};

export const getUsers = () => request('/admin/users');
export const getScales = () => request('/admin/scales');
export const getDailyQuestions = (userId, filters) =>
    request(
        `/admin/users/${encodeURIComponent(userId)}/daily-questions${query(filters)}`
    );
export const getScaleSessions = (userId, filters) =>
    request(
        `/admin/users/${encodeURIComponent(userId)}/scale-sessions${query(filters)}`
    );
export const exportMetrics = (userId, filters) =>
    download(
        `/admin/users/${encodeURIComponent(userId)}/metrics/export.xlsx${query(filters)}`
    );
export const getPublicOrganizations = () =>
    publicRequest('/staff/organizations');
export const submitApplication = (application) =>
    publicRequest('/staff/applications', {
        method: 'POST',
        body: JSON.stringify(application),
    });
