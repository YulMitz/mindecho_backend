# Tasks — practitioner-onboarding

Repo: `/home/mindecho_backend`. Rules: this repo's `AGENTS.md` wins — do NOT commit, push, or
run the dev/prod compose files. Tests run under `docker-compose.test.yml` or local Vitest.

Depends on `admin-roles-and-orgs`, already merged at `2c37b3c`. Do not weaken anything it
established: tenancy scoping and de-identification live inside `adminMetricsService` /
`adminExportService`, staff auth populates `req.staff` and never `req.user`, and `requireDev`
reads the database role.

## 0. Schema approval — BLOCKING (~0.25h)

- [ ] 0.1 This change requires a Prisma schema change (`PractitionerApplication`, `AuditLog`,
      and a join code on `Organization`). Post the exact proposed models and the migration plan
      as a card comment and `kanban_block` with `kind=needs_input`. Do not write a migration
      first. Note in your proposal how you intend to keep audit rows immutable at the data
      layer, and what indexes the audit list view will need.

## 1. Data model (~2h, after 0.1 is approved)

- [ ] 1.1 `PractitionerApplication`: applicant name, email, job title, target organization,
      stated affiliation evidence, state (pending / approved / rejected), deciding developer,
      decided timestamp, rejection reason, created timestamp. A partial unique constraint
      preventing two pending applications for the same email.
- [ ] 1.2 `AuditLog`: actor id, actor class (dev / staff), actor organization, action, resource,
      subject ids, export format, subject count, outcome (served / refused), IP, created
      timestamp. Index for reverse-chronological listing filtered by actor, subject,
      organization, and date.
- [ ] 1.3 `Organization` gains a unique join code. Generate it with a cryptographically secure
      source; it must not be sequential or guessable.
- [ ] 1.4 `StaffAccount` gains a nullable link to the application that created it, so every
      account traces to a decision.
- [ ] 1.5 Additive migration. Existing rows remain valid. Backfill the join code for existing
      organizations. Do not backfill `User.organizationId`.

## 2. Audit log — the core of this change (~3h)

- [ ] 2.1 `src/services/auditService.js` with a single write path. Every caller uses it.
- [ ] 2.2 Wire audit writes into `adminMetricsService` and `adminExportService`. Put them where
      scoping already lives so a new read path cannot skip them — the same reason C1 and C2
      built that choke point.
- [ ] 2.3 For exports, the audit row MUST be committed before the first byte is streamed. If
      the write fails, the export fails. State how you ordered this against the streaming
      response and how you tested it.
- [ ] 2.4 Record refused attempts as well as served ones, including out-of-scope requests.
      Note that scoping makes an out-of-scope subject indistinguishable from a nonexistent one
      in the RESPONSE — that must not change. The audit row may record the truth internally.
- [ ] 2.5 Audit rows carry no measurement values, no questionnaire answers, no message content.
- [ ] 2.6 No update or delete path anywhere. Enforce at the data layer as well as in code, and
      say how.
- [ ] 2.7 `GET /api/admin/audit-log`, developer-only, reverse chronological, filterable by
      actor, subject, organization, and date range.

## 3. Application and review (~3h)

- [ ] 3.1 `POST /api/staff/applications` — unauthenticated, since an applicant has no account.
      Validate that the named organization exists and is active. Refuse a second pending
      application from the same address. The response must not reveal whether an account
      already exists for that address.
- [ ] 3.2 Rate-limit the public application endpoint. State what you chose.
- [ ] 3.3 Developer-only review endpoints: list applications, approve, reject. Rejection
      requires a reason. A decided application cannot be decided again. Approval into a
      deactivated organization is refused.
- [ ] 3.4 Approval is the ONLY code path that creates a `StaffAccount`. Confirm no other path
      exists, including seeds and scripts — task 1.7 of the previous change created a manual
      procedure; fold it into this one or make it clearly developer-bootstrap-only.
- [ ] 3.5 Set the initial password: choose an approach that does not require outbound email
      (there is none), and state it. A developer communicates the outcome out of band.
- [ ] 3.6 Developer-only deactivation of a practitioner, which also invalidates outstanding
      refresh tokens. Deactivation preserves the application record and audit history.

## 4. Organization assignment (~2h)

- [ ] 4.1 Developer-only: assign one user, reassign, clear membership. Refuse assignment to an
      inactive organization. Record who changed it and when.
- [ ] 4.2 Developer-only bulk assignment: all or nothing, reporting faulty entries, with a
      bounded size. State the limit you chose.
- [ ] 4.3 `POST /api/user/join-organization` — authenticated user presents a join code. Unknown
      or inactive code is refused without disclosing which organization it belongs to. A user
      already in an organization is refused and directed to a developer.
- [ ] 4.4 Developer-only join code rotation; the previous code stops working immediately.
- [ ] 4.5 Resist repeated invalid code attempts. State the mechanism.
- [ ] 4.6 Membership changes apply to the next request without re-authentication. If the caller
      scope caches organization membership, invalidate it.

## 5. admin-frontend (~4h)

- [ ] 5.1 New `admin-frontend/` Vue application, mirroring `dev-frontend/`'s stack. `vite.config.js`
      base `/adminWebpage/`.
- [ ] 5.2 **Credential storage keys MUST differ from `dev-frontend/`.** That application stores
      `mindecho_token` in localStorage; same-origin deployment means an identical key would let
      one application pick up the other's session. Use a distinct prefix and say what it is.
- [ ] 5.3 Implement the practitioner access token and refresh token flow, refreshing before
      expiry and sending the user back to login when refresh fails.
- [ ] 5.4 Screens: login, user list (pseudonymous), per-user metrics, metrics export.
      No chat screens — practitioners receive 403 there and the interface must not offer it.
- [ ] 5.5 Public application form, reachable without authentication.
- [ ] 5.6 `docker-compose.prod.yml` gains a bind mount for `./admin-frontend/dist`;
      `nginx/conf.d/default.conf` gains a `/adminWebpage/` location in BOTH server blocks —
      there are two, around lines 45 and 100. Do not alter the existing
      `/testWebpage/chatbot/` locations.
- [ ] 5.7 `npm ci && npm run build` in `admin-frontend/`, and show an asset URL from the built
      `index.html` beginning `/adminWebpage/`.

## 6. dev-frontend additions (~2h)

- [ ] 6.1 Application review screen: list, approve, reject with reason.
- [ ] 6.2 Organization management: create organization, view and rotate join code, assign users
      individually and in bulk.
- [ ] 6.3 Audit log viewer with the filters from task 2.7.
- [ ] 6.4 `npm run build` in `dev-frontend/` succeeds.

## 7. Tests (~4h)

- [ ] 7.1 `tests/practitionerApplication.test.js` — every scenario in
      `specs/practitioner-application/spec.md`.
- [ ] 7.2 `tests/auditLog.test.js` — every scenario in `specs/backoffice-audit-log/spec.md`,
      including: the audit row exists before bytes are sent; a failed audit write aborts the
      export; refused attempts are recorded; no sensitive values appear in audit rows.
- [ ] 7.3 `tests/orgAssignment.test.js` — every scenario in
      `specs/user-organization-assignment/spec.md`, including that a membership change takes
      effect on a practitioner's very next request without re-authentication.
- [ ] 7.4 **Audit coverage test**: enumerate every registered admin route that returns another
      person's data or produces a file, and assert each writes an audit row. It must fail when
      an unaudited data route is added — that is its purpose. Model it on the route access
      class test from the previous change.
- [ ] 7.5 Assert no code path updates or deletes an `AuditLog` row.
- [ ] 7.6 Regression: the tenancy and de-identification tests from `admin-roles-and-orgs` still
      pass unchanged. Fixture updates are allowed where this change makes the old form invalid;
      assertions are not.
- [ ] 7.7 Run the suite and paste the actual output into the handoff.

## 8. Docs (~1h)

- [ ] 8.1 Document the application flow, audit log, assignment endpoints, and join codes in
      `docs/CODEMAPS/backend.md` and `docs/CONTRIBUTING.md`.
- [ ] 8.2 Update `docs/CODEMAPS/data.md` with the new models.
- [ ] 8.3 Document new environment variables in `docs/ENV.md`. While there, note that
      `ADMIN_USERNAMES` is now only a bootstrap fallback: developer privilege comes from
      `User.role = DEV`, and editing the env alone has no effect once a DEV row exists.
- [ ] 8.4 Add an entry to `docs/FRONTEND-IMPACT.md` covering the new endpoints, the second
      frontend application, and the distinct credential storage keys.

## Definition of done

- Every scenario in all three spec files has a passing test.
- The schema change was approved by Mulkooo before the migration was written.
- No data-returning admin endpoint is unaudited.
- No path creates a `StaffAccount` except application approval.
- `admin-frontend` and `dev-frontend` do not share credential storage keys.
- `npx prisma validate` passes; the migration is additive.
- Changes are left uncommitted on a feature branch in the worktree for Mulkooo to review.
