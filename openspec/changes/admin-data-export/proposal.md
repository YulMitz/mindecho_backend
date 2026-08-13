## Why

Once the backoffice can display metrics and chat sessions, the recurring need is to take
that data out of the browser: counsellors and researchers work in Excel, and reviewing a
user's therapeutic trajectory means reading whole conversations offline, not scrolling a
web table. Today there is no export path at all, so the only way to hand someone data is a
manual database dump.

Export is also where privacy leaks happen. A later change introduces practitioner accounts
that may only see de-identified data; if export is built in the browser from already-fetched
JSON, every future access rule has to be re-implemented there and will eventually be missed.
This change therefore establishes exports as server-generated, authorized artifacts.

## What Changes

- Add `GET /api/admin/users/:userId/metrics/export.xlsx` producing a workbook of one user's
  daily self-reports and questionnaire results.
- Add `POST /api/admin/export/metrics.xlsx` accepting multiple `userIds` and a date range,
  producing a combined workbook for batch analysis.
- Add `GET /api/admin/sessions/:sessionId/export.txt` producing a plain-text transcript of a
  single chat session.
- Add `POST /api/admin/export/sessions` accepting a `userId` and a list of `sessionIds`,
  producing a ZIP archive containing one text file per session.
- Add multi-select checkboxes and a "download selected" control to the chat session list in
  the dev backoffice, plus download buttons on the metrics view.
- Generate all workbooks and archives server-side with a streaming writer, so exports are
  produced under the same authorization path as the JSON endpoints.

## Capabilities

### New Capabilities

- `admin-data-export`: Defines how backoffice users export metric data as Excel workbooks and
  chat sessions as text files or archives, including file formats, naming, timestamp
  handling, and authorization.

### Modified Capabilities

- None. `admin-metrics-visibility` gains sibling export endpoints but its own behaviour is unchanged.

## Non-goals

- No de-identification, redaction, or practitioner-scoped filtering — that is
  `admin-roles-and-orgs`. This change only prepares the choke point that will enforce it.
- No PDF, CSV, or JSON export formats.
- No scheduled, emailed, or asynchronous exports; every export is a synchronous download.
- No export of LLM statistics, diaries, or the deprecated `MentalHealthMetric` model.
- No audit-log persistence of who exported what — that arrives with the roles change.

## Impact

- Node backend: a new `src/services/adminExportService.js`, new handlers in
  `src/controllers/adminController.js`, new routes in `src/routes/admin.js`.
- Dependencies: an Excel writer (`exceljs`) and a ZIP writer (`archiver` or equivalent) are
  required. Both are new production dependencies and MUST be confirmed with Mulkooo before
  being added.
- Frontend: `test-frontend/src/api/admin.js` gains blob-download helpers,
  `AdminUserChatsView.vue` gains multi-select, and the metrics view gains download buttons.
- Data: read-only. No schema change and no migration.
