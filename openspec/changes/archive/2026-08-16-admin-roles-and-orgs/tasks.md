# Tasks — admin-roles-and-orgs

Repo: `/home/mindecho_backend`. Rules: this repo's `AGENTS.md` wins — do NOT commit, push, or
run the dev/prod compose files. Tests run under `docker-compose.test.yml` or local Vitest.

This is the change that decides whether one counselling unit can see another unit's students.
Depth of verification matters more than speed of delivery. If something is ambiguous, block
and ask rather than guessing.

## 0. Schema approval — BLOCKING (~0.25h)

- [ ] 0.1 This change requires a Prisma schema change (`Organization`, `StaffAccount`,
      `StaffRefreshToken`, and `User.organizationId`). `AGENTS.md` requires asking Mulkooo
      before touching `prisma/`. Post the exact proposed models and the migration plan as a
      card comment and `kanban_block` until he confirms. Do not write a migration first.

## 1. Data model (~2h, after 0.1 is approved)

- [ ] 1.1 `prisma/models/Organization.prisma`: `id`, `name`, `type`, `code` (unique),
      `isActive`, `createdAt`, `updatedAt`. Relations to `User` and `StaffAccount`.
- [ ] 1.2 `User` gains `organizationId String?` plus the relation. Nullable on purpose —
      ordinary app registration does not collect it yet. Do NOT backfill existing rows.
- [ ] 1.3 `prisma/models/Staff.prisma`: `StaffAccount` with `id`, `email` (unique),
      `password`, `name`, `jobTitle`, `role`, `isActive`, required `organizationId`,
      timestamps. Keep it entirely separate from `User` — no shared table, no shared unique
      index, no polymorphic relation.
- [ ] 1.4 `StaffRefreshToken`: `id`, `staffAccountId`, a hashed token value, `expiresAt`,
      `revokedAt`, `createdAt`. Store a hash, never the raw token.
- [ ] 1.5 Add a `role` field usable for the developer role, so `requireAdmin` can read a
      database role instead of the environment allowlist. State in the handoff which table
      you put it on and why.
- [ ] 1.6 Write the migration. Confirm it is additive and that existing rows remain valid.
- [ ] 1.7 A seed or documented procedure for creating the first organization and the first
      practitioner account, since C4's self-registration does not exist yet.

## 1.5 Naming unification (~1h)

The word `admin` currently means two different things, which is exactly the confusion this
change must not ship with. Adopt one vocabulary:

- **`dev`** — the developer-team backoffice and its privilege level.
- **`staff`** — external practitioners.
- **`admin`** — retained ONLY as the URL prefix `/api/admin/**`, which is already deployed.

- [ ] 1.5.1 `git mv src/middleware/requireAdmin.js src/middleware/requireDev.js` and rename the
      exported guard `requireAdmin` → `requireDev`. Update `src/routes/admin.js:3,19`.
- [ ] 1.5.2 Do NOT rename any URL path. `/api/admin/**` stays exactly as it is — renaming it
      would break the already-deployed `dev-frontend`.
- [ ] 1.5.3 Update every reference in `docs/CODEMAPS/architecture.md`,
      `docs/CODEMAPS/backend.md`, `docs/CODEMAPS/INDEX.md`.
- [ ] 1.5.4 Use `dev`-prefixed names for anything new on the developer side (`req.dev`, the
      developer role value, `devOnly` route classes) and `staff`-prefixed names on the
      practitioner side. No new identifier should use `admin` for a privilege concept.

## 2. Staff authentication (~3h)

- [ ] 2.1 `src/controllers/staffAuthController.js`: login, refresh, logout. Access token
      lifetime in hours (pick a value, justify it); refresh token lifetime in days.
- [ ] 2.2 Every issued token carries an explicit account-class claim. Ordinary user tokens
      must also carry theirs — add it in `authController.js` — so that a token missing the
      claim can be rejected rather than assumed. Note this makes every previously-minted token
      invalid, including those built by existing C1/C2 test fixtures; updating those fixtures
      to mint the new form is expected (see task 6.8).
- [ ] 2.3 `src/middleware/authenticateStaff.js` populates **`req.staff`** and MUST NOT set
      `req.user` under any circumstance. This is the structural guarantee that `requireDev`
      cannot be satisfied by a practitioner; treat it as inviolable.
- [ ] 2.4 `src/middleware/auth.js` (`authenticate`) rejects any token whose class is not the
      ordinary user class.
- [ ] 2.5 Refresh rejects tokens that are expired, revoked, belong to a deactivated account,
      or belong to a deactivated organization.
- [ ] 2.6 A refresh token presented as a bearer credential on a data endpoint is rejected.
- [ ] 2.7 `src/routes/staffAuth.js`, mounted on its own path. Ordinary `/api/auth` is untouched.
- [ ] 2.8 Rework the renamed `src/middleware/requireDev.js` to read the database role,
      retaining the environment allowlist ONLY as a bootstrap fallback when no developer role
      exists anywhere, and log when that fallback fires.

## 3. Caller scope and tenancy (~3h)

- [ ] 3.1 Define one caller-scope object built by the auth middlewares — developer
      (unrestricted) or practitioner (bound to one organization). Nothing downstream should
      re-derive privilege from the request.
- [ ] 3.2 `adminMetricsService` and `adminExportService` take the caller scope as a REQUIRED
      argument. Calling them without it must throw, not default to unrestricted. Every
      existing call site is updated.
- [ ] 3.3 Apply the organization filter inside those services. Do not add it in controllers —
      C1 and C2 deliberately built this choke point so that JSON and file exports are covered
      by one implementation.
- [ ] 3.4 Out-of-organization and organization-less subjects are indistinguishable from
      unknown subjects: same status, same body, no existence signal.
- [ ] 3.5 Batch requests containing any out-of-scope subject are rejected whole. No partial
      results, and the rejection must not reveal which subjects exist.

## 4. De-identification (~2h)

- [ ] 4.1 One shared de-identification helper, applied by the services — not by controllers,
      and not separately by the export path.
- [ ] 4.2 Strip `name`, `email`, `nickname`, `avatar`, `dateOfBirth` for practitioner callers.
- [ ] 4.3 Stable pseudonyms: same subject, same pseudonym across requests; not reversible to
      the underlying id by the recipient. State your derivation and why it is not reversible.
- [ ] 4.4 Prove the same helper covers xlsx output — a workbook produced for a practitioner
      must contain pseudonyms and no identifying columns.

## 5. Route access classes (~1.5h)

- [ ] 5.1 Give every `/api/admin/**` route an explicit access class: developer-only, or
      developer-and-practitioner. A route registered without one is treated as developer-only.
- [ ] 5.2 Developer-only: LLM statistics, all chat endpoints, all session transcript and
      archive exports, any practitioner administration.
- [ ] 5.3 Developer-and-practitioner: user list, daily self-reports, questionnaire results,
      scale catalogue, metrics workbook export.
- [ ] 5.4 Confirm no chat-derived field — message text, excerpt, session title, or summary —
      appears in any practitioner-permitted response.

## 6. Tests (~4h)

- [ ] 6.1 `tests/staffAuth.test.js`: every scenario in `specs/staff-authentication/spec.md`,
      including cross-class token rejection in both directions, refresh revocation,
      deactivated account and deactivated organization, and refresh-token-as-access-token.
- [ ] 6.2 `tests/tenancy.test.js`: every scenario in `specs/organization-tenancy/spec.md`.
      Build at least two organizations with users in each and assert a practitioner in one
      cannot observe the other — including that the response for an out-of-scope subject is
      byte-identical to the response for a nonexistent one.
- [ ] 6.3 `tests/practitionerBoundary.test.js`: every scenario in
      `specs/practitioner-data-boundary/spec.md`, including 403 on all chat and transcript
      routes with zero file bytes emitted.
- [ ] 6.4 **Route coverage test**: enumerate every registered `/api/admin/**` route and assert
      each one, with practitioner credentials, either scopes and de-identifies or returns 403.
      This must fail when a new unclassified route is added — that is its purpose.
- [ ] 6.5 The allowlist-mistake test: a practitioner whose address is in `ADMIN_USERNAMES`
      still receives 403 on developer-only routes.
- [ ] 6.6 Assert services throw when called without a caller scope.
- [ ] 6.7 Assert no identifier named for a privilege concept uses `admin`: grep the source for
      `requireAdmin` and `req.admin` and assert zero hits outside the `/api/admin` URL strings.
- [ ] 6.8 Regression: all C1 and C2 tests still pass for developer callers, with their
      assertions unchanged. Test FIXTURES may be updated where this change makes the old form
      invalid — notably, C1/C2 helpers that mint bearer tokens must now include the account
      class claim, since a classless token is required to be rejected. Updating a fixture so
      it produces a valid token of the new form is expected and correct. What you must NOT do
      is weaken an assertion, delete a case, or soften production behaviour to make an old
      test pass. State every fixture you touched and why.
- [ ] 6.9 Run the suite and paste the actual output into the handoff.

## 7. Docs (~1h)

- [ ] 7.1 Document the staff auth endpoints, token lifetimes, the access-class table, and the
      de-identification contract in `docs/CODEMAPS/backend.md` and `docs/CONTRIBUTING.md`.
- [ ] 7.2 Document the new environment variables in `docs/ENV.md`, and note there that
      `JWT_EXPIRE` is currently `30d` for ordinary users while staff access tokens are short-lived.
- [ ] 7.3 Update `docs/CODEMAPS/data.md` with the new models.
- [ ] 7.4 **Add an entry to `docs/FRONTEND-IMPACT.md`** describing the breaking parts of this
      change: the `requireAdmin` → `requireDev` rename, the second account population, the
      caller-dependent response shapes (identifying fields absent for practitioners), and
      chat becoming developer-only. That file already carries a provisional entry for this
      change — replace it with what was actually built.

## Definition of done

- Every scenario in all three spec files has a passing test.
- The schema change was approved by Mulkooo before the migration was written.
- No practitioner-reachable path returns identifying fields or chat content.
- Services cannot be called without a caller scope.
- `npx prisma validate` passes; the migration is additive.
- Changes are left uncommitted on a feature branch in the worktree for Mulkooo to review.
