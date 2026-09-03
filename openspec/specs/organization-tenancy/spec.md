# organization-tenancy Specification

## Purpose
TBD - created by archiving change admin-roles-and-orgs. Update Purpose after archive.
## Requirements
### Requirement: Organizations exist as first-class entities
The system SHALL model the units that practitioners belong to — school counselling offices,
community mental-health bodies, and similar — so that data access can be confined to one unit.

#### Scenario: An organization is recorded
- **WHEN** an organization exists in the system
- **THEN** it SHALL carry a stable identifier, a display name, a unit type, a unique short code, and an active flag

#### Scenario: A user belongs to an organization
- **WHEN** a user record is read
- **THEN** it SHALL expose an optional organization association
- **AND** a user with no organization SHALL remain valid, since ordinary app registration does not yet collect one

#### Scenario: An inactive organization is not usable
- **WHEN** an organization is marked inactive
- **THEN** the system SHALL reject authentication for staff accounts belonging to it

### Requirement: Practitioner reads are confined to their own organization
The system SHALL confine every practitioner-facing query to the practitioner's own
organization, so that no practitioner can observe a person belonging to another unit.

#### Scenario: Practitioner lists users
- **WHEN** a practitioner requests the user list
- **THEN** the system SHALL return only users whose organization matches the practitioner's own
- **AND** SHALL NOT disclose the number or existence of users outside it

#### Scenario: Practitioner requests a specific out-of-scope user
- **WHEN** a practitioner requests data for a user belonging to a different organization
- **THEN** the system SHALL respond as though that user does not exist
- **AND** SHALL NOT distinguish this case from a genuinely unknown identifier

#### Scenario: Practitioner requests a user with no organization
- **WHEN** a practitioner requests data for a user whose organization is unset
- **THEN** the system SHALL respond as though that user does not exist

#### Scenario: Scoping is enforced in the shared data layer
- **WHEN** any practitioner-facing read is served, whether it returns JSON or a generated file
- **THEN** the organization filter SHALL be applied inside the shared metrics and export services
- **AND** SHALL NOT depend on an individual route handler remembering to apply it

#### Scenario: A caller scope is always required
- **WHEN** a shared metrics or export service function is invoked
- **THEN** it SHALL require an explicit caller scope argument
- **AND** SHALL fail rather than defaulting to unrestricted access when that argument is absent

#### Scenario: Developer access is unrestricted
- **WHEN** a developer requests any admin data
- **THEN** the system SHALL return data across all organizations, unchanged from present behaviour

### Requirement: Batch operations cannot mix organizations
The system SHALL prevent a practitioner from assembling a request that reaches beyond their
own organization, including through multi-subject batch endpoints.

#### Scenario: Practitioner submits a batch containing an out-of-scope subject
- **WHEN** a practitioner submits a batch request in which any requested subject lies outside their organization
- **THEN** the system SHALL reject the whole request
- **AND** SHALL NOT return a partial result covering only the permitted subjects

#### Scenario: Rejection does not leak membership
- **WHEN** such a batch request is rejected
- **THEN** the response SHALL NOT reveal which of the requested subjects exist or which organization they belong to

