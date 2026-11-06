export function apiError(status, data, contentType = '') {
    const missingRoute =
        status === 404 && !contentType.includes('application/json');
    const message = missingRoute
        ? '此功能的伺服器介面尚未提供，請聯絡系統管理員確認後端版本。'
        : status === 404 && data.message === 'User not found'
          ? '找不到此學生，或您目前無法存取。請回個別學生查詢更新資料。'
          : data.message || `Request failed: ${status}`;
    return Object.assign(new Error(message), {
        status,
        code: missingRoute ? 'API_ROUTE_UNAVAILABLE' : 'API_REQUEST_FAILED',
    });
}
