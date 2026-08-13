## Why

The dev backoffice (`test-frontend`, soon `dev-frontend`) can list users, show LLM stats, and
read chat sessions, but it cannot see any of the mental-health data the product actually
collects. Daily self-reports (`DailyQuestion`) and formal psychological questionnaires
(`Scale` / `ScaleSession`: PHQ-9, GAD-7, BSRS-5, RFQ-8) are written by the app and never
surfaced anywhere a human can review them. Reviewing a user's trajectory today requires a
direct database query.

This change adds read-only admin visibility over both datasets, with timestamps, as the
foundation the export feature (`admin-data-export`) and the later practitioner backoffice
build on.

## What Changes

- Add `GET /api/admin/users/:userId/daily-questions` returning paginated daily self-reports
  ordered by `entryDate`, each carrying its stored timestamps.
- Add `GET /api/admin/users/:userId/scale-sessions` returning questionnaire sessions with
  scale code/name, `totalScore`, `createdAt`, and optionally per-question answers.
- Add `GET /api/admin/scales` listing the seeded scales so the UI can filter by instrument.
- Re-enable `GET /api/main/scales/:code/questions`, currently commented out, so questionnaire
  answers can be rendered against their question text instead of bare ordinals.
- Add a dev-frontend view at `/admin/users/:userId/metrics` showing a daily-report time
  series and a questionnaire score history, both filterable by date range.
- All timestamps are emitted as ISO-8601 UTC by the API; the UI renders them in Asia/Taipei.

## Capabilities

### New Capabilities

- `admin-metrics-visibility`: Defines how the dev backoffice reads users' daily self-report
  and psychological questionnaire data, including timestamp fidelity and access control.

### Modified Capabilities

- None.

## Non-goals

- No export or download in this change — that is `admin-data-export`.
- No roles, organizations, de-identification, or practitioner accounts — that is
  `admin-roles-and-orgs`. Access here remains the existing `ADMIN_USERNAMES` allowlist.
- No changes to how the app writes metrics, and no migration or removal of the deprecated
  `MentalHealthMetric` model. It is excluded from this feature by design.
- No analytics beyond straight time-series display.
- No admin-frontend split — this change extends the existing dev backoffice only.

## Impact

- Node backend: `src/routes/admin.js`, `src/controllers/adminController.js`, a new
  read-only service for metric queries, `src/routes/main.js` (re-enable one scale route).
- Frontend: `test-frontend/src/api/admin.js`, `test-frontend/src/router/index.js`, a new
  `AdminUserMetricsView.vue`. A charting dependency is permitted.
- Data: read-only. No Prisma schema change and no migration.
- `MentalHealthMetric` stays untouched and marked WAITING TO BE DEPRECATED.
