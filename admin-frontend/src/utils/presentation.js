export const dimensions = [
    { key: 'mental', label: '心理狀態' },
    { key: 'emotion', label: '情緒感受' },
    { key: 'sleep', label: '睡眠狀況' },
    { key: 'physical', label: '身體狀態' },
    { key: 'diet', label: '飲食狀況' },
];
export const studentId = (user) => user.pseudonym || user.userId;
export const date = (value, time = false) => {
    if (!value || !Number.isFinite(new Date(value).getTime()))
        return '尚無紀錄';
    return new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        ...(time && { hour: '2-digit', minute: '2-digit', hour12: false }),
    }).format(new Date(value));
};
export const dateFilters = (from, to) => ({
    from: from ? `${from}T00:00:00+08:00` : '',
    to: to ? `${to}T23:59:59.999+08:00` : '',
});
export function activityGroup(value, now = Date.now()) {
    if (!value || !Number.isFinite(new Date(value).getTime())) return 'never';
    const days = (now - new Date(value).getTime()) / 86400000;
    if (days < 0) return 'unknown';
    return days <= 7 ? 'week' : days <= 30 ? 'month' : 'older';
}
export function filterStudents(
    users,
    { search = '', active = '', activity = '', sort = 'recent' } = {},
    now = Date.now()
) {
    const result = users.filter(
        (user) =>
            String(studentId(user))
                .toLowerCase()
                .includes(search.trim().toLowerCase()) &&
            (active === '' || user.isActive === (active === 'active')) &&
            (!activity || activityGroup(user.lastLoginAt, now) === activity)
    );
    return result.sort((a, b) => {
        if (sort === 'code')
            return String(studentId(a)).localeCompare(
                String(studentId(b)),
                'zh-TW',
                { numeric: true }
            );
        const aTime = Date.parse(a.lastLoginAt),
            bTime = Date.parse(b.lastLoginAt);
        if (!Number.isFinite(aTime)) return Number.isFinite(bTime) ? 1 : 0;
        if (!Number.isFinite(bTime)) return -1;
        return sort === 'oldest' ? aTime - bTime : bTime - aTime;
    });
}
export function chartPoints(records, valueKey, dateKey = 'entryDate') {
    return records
        .filter((row) => Number.isFinite(Date.parse(row[dateKey])))
        .map((row) => ({
            id: row.id,
            time: Date.parse(row[dateKey]),
            date: row[dateKey],
            value:
                typeof row[valueKey] === 'number' &&
                Number.isFinite(row[valueKey])
                    ? row[valueKey]
                    : null,
        }))
        .sort((a, b) => a.time - b.time);
}
export const moodLabels = {
    VERY_BAD: '很不好',
    BAD: '不太好',
    OKAY: '普通',
    GOOD: '不錯',
    HAPPY: '開心',
};
export const scaleHelp = {
    'PHQ-9':
        '病人健康問卷：了解憂鬱相關感受。請依本系統採用的題目版本與計分方式解讀。',
    'GAD-7': '廣泛性焦慮量表：了解焦慮相關感受。分數需配合填答內容及專業評估。',
    'BSRS-5': '簡式健康量表：了解近期心理困擾，常稱為心情溫度計。',
    'RFQ-8': '反思功能問卷：了解對自己與他人心理狀態的理解方式。',
};
