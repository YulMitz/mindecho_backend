## Why

`admin-roles-and-orgs` built the wall: organizations, practitioner accounts, tenancy scoping,
and de-identification. Three things are still missing before a single practitioner can be let
in.

First, there is no way to become a practitioner. Accounts can only be created by hand against
the database, which does not scale past the first pilot unit and leaves no record of who
vouched for whom.

Second, and more seriously, a practitioner can already export an entire organization's mental
health data and the system keeps no record of it. In a school counselling or community mental
health setting that is not defensible. Export without an audit trail is the gap that turns a
privacy design into a privacy incident.

Third, `User.organizationId` is null for every existing user. The tenancy filter works
correctly and therefore shows practitioners nothing at all. Somebody has to be able to place
users into organizations.

## What Changes

- Add a `PractitionerApplication` record with a pending, approved, or rejected state, capturing
  who applied, for which organization, who decided, when, and the reason for a rejection.
- Add a public application endpoint and a developer-facing review surface; approving an
  application is what creates the `StaffAccount`, and no other path creates one.
- Add an `AuditLog` recording every act of reading or exporting another person's data through
  the backoffice, retroactively covering the endpoints delivered in `admin-metrics-view` and
  `admin-data-export`.
- Add developer-only tools for placing users into organizations: individual assignment, bulk
  assignment, and an organization join code that lets a user be attached without an
  administrator editing rows by hand.
- Add `admin-frontend/`, a separate Vue application for practitioners, served at its own path,
  storing its credentials under keys distinct from the developer application.

## Capabilities

### New Capabilities

- `practitioner-application`: How a person becomes a practitioner — application, review,
  approval, rejection, and the account creation that follows.
- `backoffice-audit-log`: What is recorded when backoffice data is read or exported, and the
  guarantees that recording carries.
- `user-organization-assignment`: How ordinary users come to belong to an organization.

### Modified Capabilities

- `admin-data-export`: every export is recorded in the audit log before its bytes are sent.
- `admin-metrics-visibility`: practitioner reads of another person's records are recorded.

## Non-goals

- No change to the MindEcho mobile application. Organization membership is assigned from the
  backend in this change; collecting it during app registration is a separate cross-project
  decision.
- No self-service practitioner password reset, invitation emails, or any outbound mail. A
  developer communicates the outcome of an application out of band.
- No editing or deletion of audit records by anyone, including developers.
- No analytics, dashboards, or reporting built on the audit log; this change writes and lists it.
- No change to the tenancy or de-identification rules established by `admin-roles-and-orgs`.
- No organization self-management by practitioners; organizations remain developer-created.

## Impact

- Data: new `PractitionerApplication`, `AuditLog`, and an organization join code. **This is a
  Prisma schema change and requires Mulkooo's explicit approval before any migration is
  written.**
- Backend: new application and audit services; audit writes added to existing admin metrics
  and export handlers; new developer endpoints for review and for organization assignment.
- Frontend: a new `admin-frontend/` application, plus review and assignment screens added to
  `dev-frontend/`.
- Deployment: a second static bundle and a second nginx location. `admin-frontend` is served
  from a distinct path and must not share credential storage with `dev-frontend`.
- Risk: until this change ships, practitioners have no interface and no export accountability.
  No practitioner account should be issued before it does.
