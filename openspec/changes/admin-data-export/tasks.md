# Tasks — admin-data-export

Repo: `/home/mindecho_backend`. Depends on `admin-metrics-view` being implemented first —
this change reuses `src/services/adminMetricsService.js`. Rules: this repo's `AGENTS.md`
wins — do NOT commit, push, or run the dev/prod compose files.

## 0. Dependency approval — BLOCKING (~0.25h)

- [ ] 0.1 This change needs two new production dependencies: an Excel writer (`exceljs`) and
      a ZIP writer (`archiver`). `AGENTS.md` requires asking the human owner before adding
      dependencies. Comment on the card with the exact packages and versions and BLOCK until
      Mulkooo confirms. Do not install first and ask later.

## 1. Export service (~2h)

- [ ] 1.1 Create `src/services/adminExportService.js`. It MUST obtain its rows by calling
      `adminMetricsService` functions, not by writing its own Prisma queries — the spec
      requires exports and views to share one data path so future access rules apply to both.
- [ ] 1.2 `buildMetricsWorkbook({ userIds, from, to })` returning a streamable workbook with
      two worksheets: daily self-reports and questionnaire results. First column of every
      row is the timestamp; when more than one user is included, a user identifier column
      follows it.
- [ ] 1.3 Timestamps are written as real date-time cells rendered in Asia/Taipei, not as
      opaque strings. State the formatting approach in the handoff.
- [ ] 1.4 `buildSessionTranscript(session)` returning the plain-text transcript: header block
      (session id, title, user id, chatbot type, provider, created time, message count),
      then messages in ascending time order, each with an Asia/Taipei timestamp and a
      speaker label. Define the exact layout once here and reuse it for archive entries.
- [ ] 1.5 The transcript MUST include every message. `MAX_MESSAGES_PER_SESSION` truncation
      applies to the paginated view only — do not reuse that query.
- [ ] 1.6 `buildSessionsArchive({ userId, sessionIds })` streaming a ZIP with one entry per
      session, named `<createdAt date>_<sessionId>.txt`.
- [ ] 1.7 Define and export the batch limits (max users per workbook, max sessions per
      archive) as named constants. Pick defensible defaults and say why in the handoff.
- [ ] 1.8 Never reference `prisma.mentalHealthMetric`.

## 2. Endpoints (~1.5h)

- [ ] 2.1 `GET /users/:userId/metrics/export.xlsx` — 404 for unknown user; correct
      content type and `Content-Disposition` filename including user id and generation date.
- [ ] 2.2 `POST /export/metrics.xlsx` — body `{ userIds[], from?, to? }`; 400 on empty list,
      on unknown ids (naming them), and on exceeding the limit. No partial files.
- [ ] 2.3 `GET /sessions/:sessionId/export.txt` — 404 for unknown session; content type
      `text/plain; charset=utf-8`.
- [ ] 2.4 `POST /export/sessions` — body `{ userId, sessionIds[] }`; 400 on empty list, on a
      session not owned by that user, and on exceeding the limit. No partial archives.
- [ ] 2.5 Stream responses rather than buffering whole files in memory.
- [ ] 2.6 On a failure mid-generation, do not leave a half-written file masquerading as
      success — decide the error path before streaming starts and state it in the handoff.

## 3. Backend tests (~2.5h)

- [ ] 3.1 `tests/adminExport.test.js` covering every scenario in the spec file.
- [ ] 3.2 Excel assertions: parse the produced buffer back and assert worksheet names, the
      header row, the first column being a timestamp, and the row count for a known fixture.
      Do not assert only on the HTTP status.
- [ ] 3.3 Transcript assertions: header fields present, chronological order, both speaker
      labels present, and — importantly — that a session with more messages than
      `MAX_MESSAGES_PER_SESSION` exports all of them.
- [ ] 3.4 Archive assertions: entry count matches the request, entry names are unique, and a
      cross-user `sessionId` is rejected with 400 and no archive bytes.
- [ ] 3.5 Authorization: 403 for non-admin and 401 for unauthenticated, asserted on every
      export route, with no file bytes in the body.
- [ ] 3.6 Assert `mentalHealthMetric` is never queried during any export.
- [ ] 3.7 Run the suite and paste the actual output into the handoff.

## 4. Frontend — download plumbing (~1h)

- [ ] 4.1 Add blob-download helpers to `test-frontend/src/api/admin.js` that carry the auth
      header, read the filename from `Content-Disposition`, and trigger a browser save.
- [ ] 4.2 On a non-OK response, surface the error and do not save the response body as a file.

## 5. Frontend — session multi-select (~1.5h)

- [ ] 5.1 Add a checkbox per session in `AdminUserChatsView.vue`, plus select-all for the
      current page.
- [ ] 5.2 Add a "下載選取的對話" button that is disabled while the selection is empty and
      shows a progress state while the archive is being produced.
- [ ] 5.3 Add a per-session single-file download control.

## 6. Frontend — metrics download (~0.5h)

- [ ] 6.1 Add a download button to `AdminUserMetricsView.vue` that exports the currently
      applied user and date range.
- [ ] 6.2 Add a batch export control to `AdminUsersView.vue` for selected users.

## 7. Docs (~0.5h)

- [ ] 7.1 Document the four export endpoints in `docs/CODEMAPS/backend.md` and
      `docs/CONTRIBUTING.md`, including the batch limits and the transcript format.

## Definition of done

- Every scenario in the spec has a passing test.
- New dependencies were approved by Mulkooo before installation.
- `npm run build` succeeds in `test-frontend/`.
- No export path queries `MentalHealthMetric`.
- Changes are left uncommitted on a feature branch in the worktree for Mulkooo to review.
