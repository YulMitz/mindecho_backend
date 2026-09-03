# practitioner-data-boundary Specification

## Purpose
TBD - created by archiving change admin-roles-and-orgs. Update Purpose after archive.
## Requirements
### Requirement: Practitioners never see identifying information
The system SHALL remove personally identifying fields from every practitioner-facing response
and generated file, so that a practitioner observes wellbeing data without observing identities.

#### Scenario: Identifying fields are withheld
- **WHEN** any practitioner-facing response or file describes a person
- **THEN** it SHALL omit that person's name, email address, nickname, avatar, and date of birth

#### Scenario: A stable pseudonym is supplied instead
- **WHEN** a person appears in practitioner-facing output
- **THEN** the system SHALL supply a pseudonym in place of identifying fields
- **AND** the same person SHALL receive the same pseudonym across requests, so a trajectory can be followed over time

#### Scenario: Pseudonyms do not leak the underlying identifier
- **WHEN** a pseudonym is generated
- **THEN** it SHALL NOT be reversible to the underlying record identifier by a recipient

#### Scenario: De-identification applies to files as well as responses
- **WHEN** a practitioner exports data
- **THEN** the generated file SHALL carry the same pseudonyms and the same omissions as the equivalent JSON response
- **AND** the file SHALL be produced by the same de-identification path, not a separate implementation

#### Scenario: Developer output is unaffected
- **WHEN** a developer requests the same data
- **THEN** identifying fields SHALL be present as before this change

### Requirement: Practitioners have no access to chat content
The system SHALL categorically deny practitioners access to conversation content, in any form.

#### Scenario: Practitioner requests a user's chat sessions
- **WHEN** a practitioner requests chat sessions for any user
- **THEN** the system SHALL return HTTP 403

#### Scenario: Practitioner requests a session transcript
- **WHEN** a practitioner requests a single-session transcript export
- **THEN** the system SHALL return HTTP 403 and SHALL emit no file content

#### Scenario: Practitioner requests a session archive
- **WHEN** a practitioner requests a multi-session archive export
- **THEN** the system SHALL return HTTP 403 and SHALL emit no archive bytes

#### Scenario: Chat content does not surface indirectly
- **WHEN** a practitioner reads any permitted endpoint
- **THEN** no message text, message excerpt, session title, or message-derived summary SHALL appear in the response

### Requirement: Practitioners may read wellbeing measurements for their own organization
The system SHALL allow practitioners the data they exist to act on: daily self-reports and
psychological questionnaire results for people in their own organization.

#### Scenario: Practitioner reads daily self-reports
- **WHEN** a practitioner requests daily self-reports for a person in their organization
- **THEN** the system SHALL return them, de-identified

#### Scenario: Practitioner reads questionnaire results
- **WHEN** a practitioner requests questionnaire results for a person in their organization
- **THEN** the system SHALL return them, de-identified

#### Scenario: Practitioner exports measurements
- **WHEN** a practitioner exports metrics for their own organization
- **THEN** the system SHALL produce a workbook containing only that organization's people, de-identified

#### Scenario: Practitioner reads developer-oriented operational data
- **WHEN** a practitioner requests service statistics or other developer-oriented operational endpoints
- **THEN** the system SHALL return HTTP 403

### Requirement: The data boundary is verified as a whole
The system SHALL be verifiable against the boundary itself, not merely against individual
endpoints, so that a future endpoint cannot quietly widen practitioner access.

#### Scenario: Every administrative endpoint is covered
- **WHEN** the practitioner boundary is verified
- **THEN** every route under the administrative surface SHALL be exercised with practitioner credentials
- **AND** each SHALL be shown to either scope and de-identify its output, or refuse with HTTP 403

#### Scenario: Cross-organization access is exercised directly
- **WHEN** the boundary is verified
- **THEN** verification SHALL include a practitioner from one organization attempting to read a person belonging to another
- **AND** SHALL demonstrate that no data and no existence signal is returned

