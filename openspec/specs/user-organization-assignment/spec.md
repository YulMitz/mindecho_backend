# user-organization-assignment Specification

## Purpose
TBD - created by archiving change practitioner-onboarding. Update Purpose after archive.
## Requirements
### Requirement: Developers can place a user into an organization
The system SHALL let developers assign ordinary users to organizations, since tenancy scoping
shows a practitioner nothing until membership exists.

#### Scenario: Developer assigns one user
- **WHEN** a developer assigns a user to an active organization
- **THEN** that user SHALL thereafter be visible to practitioners of that organization

#### Scenario: Developer reassigns a user
- **WHEN** a developer moves a user from one organization to another
- **THEN** the user SHALL become visible to the new organization's practitioners and cease to be visible to the previous one

#### Scenario: Developer removes membership
- **WHEN** a developer clears a user's organization
- **THEN** the user SHALL cease to be visible to any practitioner

#### Scenario: Assignment to an inactive organization
- **WHEN** a developer attempts to assign a user to an inactive organization
- **THEN** the system SHALL refuse the assignment

#### Scenario: Only developers may assign
- **WHEN** a practitioner attempts to assign, reassign, or clear a user's organization
- **THEN** the system SHALL return HTTP 403

#### Scenario: Assignment is recorded
- **WHEN** a user's organization membership changes
- **THEN** the system SHALL record who made the change and when

### Requirement: Developers can assign many users at once
The system SHALL support assigning users in bulk, since placing a cohort one at a time is not
workable for a real unit.

#### Scenario: Developer submits a bulk assignment
- **WHEN** a developer submits several users and a target organization
- **THEN** the system SHALL assign all of them

#### Scenario: Bulk assignment is all or nothing
- **WHEN** any user in a bulk assignment cannot be assigned
- **THEN** the system SHALL apply none of the assignments and SHALL report which entries were at fault

#### Scenario: Bulk size is bounded
- **WHEN** a bulk assignment exceeds the configured maximum
- **THEN** the system SHALL refuse it and state the limit

### Requirement: A user can join an organization with a join code
The system SHALL let a user become a member of an organization by presenting a code, so that
membership does not require a developer to edit records for every person.

#### Scenario: Organization carries a join code
- **WHEN** an organization exists
- **THEN** it SHALL have a join code that is unique across organizations

#### Scenario: User joins with a valid code
- **WHEN** an authenticated user presents a valid join code for an active organization
- **THEN** the system SHALL set that user's organization

#### Scenario: Invalid or inactive code
- **WHEN** a user presents an unknown code, or a code for an inactive organization
- **THEN** the system SHALL refuse the request without disclosing which organization the code belongs to

#### Scenario: A user already in an organization
- **WHEN** a user who already belongs to an organization presents a different join code
- **THEN** the system SHALL refuse the change and direct the matter to a developer

#### Scenario: Developer can rotate a code
- **WHEN** a developer regenerates an organization's join code
- **THEN** the previous code SHALL stop working immediately

#### Scenario: Join codes are not enumerable
- **WHEN** join codes are generated
- **THEN** they SHALL be unguessable, and repeated invalid attempts SHALL be resisted

### Requirement: Membership changes take effect immediately
The system SHALL apply membership changes to subsequent requests without requiring a
practitioner to re-authenticate, so that scoping never lags behind the record.

#### Scenario: Newly assigned user becomes visible
- **WHEN** a user is assigned to an organization while a practitioner of that organization holds a live session
- **THEN** the practitioner's next request SHALL include that user

#### Scenario: Removed user disappears
- **WHEN** a user's membership is cleared while a practitioner holds a live session
- **THEN** the practitioner's next request SHALL exclude that user, and a direct request for them SHALL respond as though they do not exist

