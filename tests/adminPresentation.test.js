import { describe, expect, test } from 'vitest';
import {
    activityGroup,
    chartPoints,
    dateFilters,
    filterStudents,
} from '../admin-frontend/src/utils/presentation.js';
const now = Date.parse('2026-10-15T00:00:00Z');
const users = [
    {
        pseudonym: 'subject-2',
        isActive: true,
        lastLoginAt: '2026-10-14T00:00:00Z',
    },
    {
        pseudonym: 'subject-1',
        isActive: false,
        lastLoginAt: '2026-09-25T00:00:00Z',
    },
    { pseudonym: 'subject-3', isActive: true, lastLoginAt: null },
];
describe('teacher data presentation', () => {
    test('combines text, account and activity filters without mutating source', () => {
        expect(
            filterStudents(
                users,
                { search: ' SUBJECT-2 ', active: 'active', activity: 'week' },
                now
            )
        ).toEqual([users[0]]);
        expect(filterStudents(users, { active: 'inactive' }, now)).toEqual([
            users[1],
        ]);
        expect(filterStudents(users, { search: 'no match' }, now)).toEqual([]);
        expect(users[0].pseudonym).toBe('subject-2');
    });
    test('sorts dates with missing dates last in both directions', () => {
        expect(
            filterStudents(users, { sort: 'oldest' }).map((u) => u.pseudonym)
        ).toEqual(['subject-1', 'subject-2', 'subject-3']);
        expect(filterStudents(users).map((u) => u.pseudonym)).toEqual([
            'subject-2',
            'subject-1',
            'subject-3',
        ]);
    });
    test('separates absent, future and boundary timestamps', () => {
        expect(activityGroup(null, now)).toBe('never');
        expect(activityGroup('bad', now)).toBe('never');
        expect(activityGroup('2026-10-16', now)).toBe('unknown');
        expect(activityGroup('2026-10-08', now)).toBe('week');
        expect(activityGroup('2026-09-15', now)).toBe('month');
        expect(activityGroup('2026-09-14', now)).toBe('older');
    });
    test('preserves zero and gaps; discards invalid dates and sorts by real time', () => {
        const records = [
            { id: 'b', entryDate: '2026-10-12', mental: null },
            { id: 'a', entryDate: '2026-10-10', mental: 0 },
            { id: 'c', entryDate: '2026-10-14', mental: '3' },
            { id: 'd', entryDate: 'bad', mental: 3 },
        ];
        expect(
            chartPoints(records, 'mental').map((p) => [p.id, p.value])
        ).toEqual([
            ['a', 0],
            ['b', null],
            ['c', null],
        ]);
    });
    test('queries the full Taipei calendar day with explicit offsets', () => {
        const range = dateFilters('2026-10-01', '2026-10-15');
        expect(new Date(range.from).toISOString()).toBe(
            '2026-09-30T16:00:00.000Z'
        );
        expect(new Date(range.to).toISOString()).toBe(
            '2026-10-15T15:59:59.999Z'
        );
        expect(dateFilters('', '')).toEqual({ from: '', to: '' });
    });
});
