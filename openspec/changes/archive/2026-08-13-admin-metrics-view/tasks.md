# Tasks — admin-metrics-view

Repo: `/home/mindecho_backend`. Rules: this repo's `AGENTS.md` wins — do NOT commit, push,
or run the dev/prod compose files. Tests run under `docker-compose.test.yml` or local Vitest.
No Prisma schema change is needed here; if you believe one is, stop and ask.

## 1. Backend — metric read service (~2h)

- [ ] 1.1 Create `src/services/adminMetricsService.js` holding all Prisma reads for this
      feature. Controllers must not query Prisma directly for metrics — a later change adds
      organization scoping, and one choke point is what makes that safe.
- [ ] 1.2 `listDailyQuestions({ userId, from, to, page, pageSize })` — resolves the user by
      `User.userId`, returns `{ user, records, total }`. `DailyQuestion.userId` stores
      `User.id` (see `metricController.js` submitDailyQuestions), so resolve the id first.
      Order by `entryDate` desc. Reuse the existing `DEFAULT_PAGE_SIZE` / `MAX_PAGE_SIZE`
      constants from `adminController.js`.
- [ ] 1.3 `listScaleSessions({ userId, scaleCode, from, to, includeAnswers })` — joins
      `Scale`, returns `totalScore` and `createdAt`; when `includeAnswers` is true include
      `ScaleAnswer` joined to `ScaleQuestion` (order, text, isReverse, value).
- [ ] 1.4 `listScales()` — all scales with `_count.questions`.
- [ ] 1.5 Never reference `prisma.mentalHealthMetric` anywhere in this file.

## 2. Backend — admin endpoints (~1.5h)

- [ ] 2.1 Add to `src/controllers/adminController.js`: `getUserDailyQuestions`,
      `getUserScaleSessions`, `listScales`. Follow the existing handler shape
      (`async (req, res, next)`, `next(err)` on failure) and the existing 404 behaviour in
      `getUserChats`.
- [ ] 2.2 Validate query params: `from` / `to` must parse as ISO-8601 or return 400;
      unknown `scaleCode` returns 400; `page` / `pageSize` clamped like `getUserChats`.
- [ ] 2.3 Wire routes in `src/routes/admin.js`:
      `GET /users/:userId/daily-questions`, `GET /users/:userId/scale-sessions`,
      `GET /scales`. They inherit `authenticate` + `requireAdmin` from the router.
- [ ] 2.4 Serialize every date as ISO-8601 UTC. Do not format dates server-side for display.

## 3. Backend — re-enable scale questions (~0.5h)

- [ ] 3.1 In `src/routes/main.js`, uncomment `router.get('/scales/:code/questions', ...)`
      and the `getScaleQuestions` import, and remove the now-stale
      "Psychological test (scales) routes are temporarily disabled" comment.
- [ ] 3.2 Confirm `getScaleQuestions` in `metricController.js` returns questions ordered by
      `order` with `text` and `isReverse`, and returns 404 for an unknown code. Fix if not.

## 4. Backend tests (~2h)

- [ ] 4.1 `tests/adminMetrics.test.js` covering every scenario in
      `specs/admin-metrics-visibility/spec.md`: list, date filter, 404 unknown user,
      empty-but-exists, scaleCode filter, unknown scaleCode 400, includeAnswers,
      403 non-admin, 401 unauthenticated.
- [ ] 4.2 Assert timestamps come back as ISO-8601 UTC strings.
- [ ] 4.3 Add a test asserting no admin metrics endpoint touches `mentalHealthMetric`
      (mock it and assert it was never called — see `tests/mocks/prisma.js`).
- [ ] 4.4 Run the suite and paste the actual result into the handoff.

## 5. Frontend — API + route (~1h)

- [ ] 5.1 Add `getUserDailyQuestions`, `getUserScaleSessions`, `getScales` to
      `test-frontend/src/api/admin.js`, matching the existing `get()` helper style.
- [ ] 5.2 Register `/admin/users/:userId/metrics` in `test-frontend/src/router/index.js`
      pointing at a new `AdminUserMetricsView.vue`.
- [ ] 5.3 Link to it from `AdminUsersView.vue` alongside the existing chats link.

## 6. Frontend — metrics view (~2h)

- [ ] 6.1 `AdminUserMetricsView.vue` with two clearly separated sections: "每日自評"
      (DailyQuestion) and "心理量表" (ScaleSession). They must not be merged into one series.
- [ ] 6.2 Date-range filter shared by both sections; scale filter for the questionnaire section.
- [ ] 6.3 Table view with the timestamp as the first column, rendered in Asia/Taipei.
- [ ] 6.4 Chart of the five daily scores over time, and of questionnaire `totalScore` per
      instrument. A charting dependency is permitted — state which one and why in the handoff.
- [ ] 6.5 Handle the empty state and the loading state explicitly.
- [ ] 6.6 `npm run build` in `test-frontend/` must succeed; paste the result.

## 7. Docs (~0.5h)

- [ ] 7.1 Add the three new admin endpoints plus the re-enabled scale-questions route to
      `docs/CODEMAPS/backend.md` and `docs/CONTRIBUTING.md`, matching their existing format.

## Definition of done

- Every scenario in the spec has a passing test.
- `npx prisma validate` still passes and `git status` shows no change under `prisma/migrations/`.
- Nothing queries `MentalHealthMetric`.
- Changes are left uncommitted on a feature branch in the worktree for Mulkooo to review.
