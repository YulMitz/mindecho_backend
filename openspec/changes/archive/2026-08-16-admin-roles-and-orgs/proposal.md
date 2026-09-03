## Why

The backoffice today has exactly two states: an account is in the `ADMIN_USERNAMES`
environment allowlist and can see every user's data, or it is not and gets 403. There is no
middle ground.

MindEcho needs one: school counselling offices and community mental-health units want to
watch their own students' and members' wellbeing, but must never see another unit's people,
and must never see identifiable individuals or chat content. That is a different privilege
level from a developer, and it cannot be expressed with an email allowlist.

This change introduces organizations, a separate practitioner account type, and — most
importantly — pushes tenancy scoping into the single data layer that both the JSON endpoints
and the file exports already share, so that a future export path cannot silently bypass it.

## What Changes

- Add an `Organization` model representing a school counselling office, community unit, or
  similar body, and give `User` an optional `organizationId`.
- Add a `StaffAccount` model for practitioners, kept deliberately separate from `User` so the
  two populations cannot be confused by a query or a middleware.
- Add a second authentication path for staff: short-lived access tokens plus refresh tokens,
  with a token type marker. Ordinary user tokens keep their current long-lived form.
- Establish a structural separation: staff authentication populates `req.staff` and never
  `req.user`, so the existing developer-only guard cannot be satisfied by a practitioner even
  if their address were added to the allowlist by mistake.
- Rename the developer guard from `requireAdmin` to `requireDev` and adopt one vocabulary
  throughout: `dev` for the developer-team backoffice, `staff` for external practitioners.
  `admin` survives only as the URL prefix `/api/admin/**`, which is already deployed and does
  not change.

- Scope every practitioner-facing read to their own organization, enforced inside
  `adminMetricsService` and `adminExportService` rather than in individual controllers.
- De-identify every practitioner-facing response and export: no name, email, nickname,
  avatar, or date of birth; a stable per-organization pseudonym instead.
- Deny practitioners all access to chat content, including transcript and archive exports.
- Convert the developer authorization check from the environment allowlist to a role recorded
  in the database, retaining the environment variable only as a bootstrap escape hatch.

## Capabilities

### New Capabilities

- `organization-tenancy`: Defines organizations, how users belong to them, and how every
  practitioner-facing query is confined to a single organization.
- `staff-authentication`: Defines the practitioner account type, its short-lived access and
  refresh token scheme, and the structural separation from ordinary user authentication.
- `practitioner-data-boundary`: Defines what a practitioner may see — de-identified metrics
  and aggregates only — and what is categorically denied, including all chat content.

### Modified Capabilities

- `admin-metrics-visibility`: its endpoints become organization-scoped and de-identified when
  the caller is a practitioner. Developer behaviour is unchanged.
- `admin-data-export`: exports gain the same scoping and de-identification, and session
  transcript and archive exports become developer-only.

## Non-goals

- No practitioner self-registration, application, or approval workflow — that is
  `practitioner-onboarding` (C4). Practitioner accounts are created by a developer in this change.
- No audit log of who exported what — also C4.
- No `admin-frontend/` application. This change delivers the backend boundary; the separate
  practitioner frontend is a follow-up, and no practitioner account should be issued until
  both exist.
- No change to how the MindEcho app registers ordinary users or collects their organization.
  `User.organizationId` is nullable and populated administratively for now.
- No change to ordinary user token lifetime or the existing `/api/auth` endpoints.
- No aggregate or statistical reporting features beyond scoping what already exists.

## Impact

- Data: new `Organization`, `StaffAccount`, `StaffRefreshToken` models; `User` gains a
  nullable `organizationId`. **This is a Prisma schema change and requires Mulkooo's explicit
  approval before any migration is written.**
- Auth: new `src/middleware/authenticateStaff.js`, new `src/controllers/staffAuthController.js`,
  new `src/routes/staffAuth.js`; `src/middleware/requireAdmin.js` is renamed to
  `src/middleware/requireDev.js` and reworked to read a database role.
- Services: `src/services/adminMetricsService.js` and `src/services/adminExportService.js`
  gain a mandatory caller-scope argument; a new de-identification helper is shared by both.
- Routes: every `/api/admin/**` route gains an explicit access class — developer-only, or
  developer-and-practitioner.
- Risk: this is the change that decides whether one unit can see another unit's students.
  Verification depth matters more than delivery speed.
