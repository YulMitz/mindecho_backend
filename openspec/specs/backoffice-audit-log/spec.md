# backoffice-audit-log Specification

## Purpose
TBD - created by archiving change practitioner-onboarding. Update Purpose after archive.
## Requirements
### Requirement: Access to another person's data is recorded
The system SHALL record every backoffice act of reading or exporting another person's data, so
that access to mental health records is accountable after the fact.

#### Scenario: A record is written for a read
- **WHEN** a backoffice caller reads another person's daily self-reports or questionnaire results
- **THEN** the system SHALL record who acted, their account class, their organization where applicable, what was accessed, the subjects involved, the time, and the originating address

#### Scenario: A record is written for an export
- **WHEN** a backoffice caller exports data in any format
- **THEN** the system SHALL record the same details, and SHALL additionally record the export format and the number of subjects covered

#### Scenario: Recording precedes delivery
- **WHEN** an export is generated
- **THEN** the audit record SHALL be committed before any file bytes are sent
- **AND** if the record cannot be written, the export SHALL fail rather than proceed unrecorded

#### Scenario: Developer activity is recorded too
- **WHEN** a developer reads or exports another person's data
- **THEN** the system SHALL record it on the same terms as a practitioner's activity

#### Scenario: Refused attempts are recorded
- **WHEN** a backoffice caller is refused access to data outside their scope
- **THEN** the system SHALL record the refused attempt

#### Scenario: Ordinary users are not audited
- **WHEN** a user reads their own data through the application
- **THEN** no backoffice audit record SHALL be written

### Requirement: Audit records are immutable
The system SHALL prevent modification or deletion of audit records, so that the record cannot
be altered by the people it describes or by those who administer them.

#### Scenario: No modification path exists
- **WHEN** the system is examined for ways to alter an audit record
- **THEN** no endpoint, service function, or administrative action SHALL update or delete one

#### Scenario: Developers cannot delete records
- **WHEN** a developer attempts to remove audit records
- **THEN** the system SHALL provide no means to do so

### Requirement: Audit records do not themselves leak content
The system SHALL record what was accessed without reproducing the sensitive content, so that
the audit log does not become a second copy of the data it protects.

#### Scenario: Record identifies rather than reproduces
- **WHEN** an audit record describes an access
- **THEN** it SHALL identify the subjects and the resource accessed
- **AND** SHALL NOT contain measurement values, questionnaire answers, or any message content

#### Scenario: Practitioner subjects appear pseudonymously where required
- **WHEN** an audit record is read back by a practitioner
- **THEN** subjects SHALL appear under the same pseudonyms used elsewhere for that practitioner

### Requirement: The audit log is readable by developers
The system SHALL let developers review the audit log, since a record no one can read serves
no purpose.

#### Scenario: Developer lists audit records
- **WHEN** a developer requests the audit log
- **THEN** the system SHALL return records in reverse chronological order, filterable by actor, by subject, by organization, and by date range

#### Scenario: Practitioner requests the audit log
- **WHEN** a practitioner requests the audit log
- **THEN** the system SHALL return HTTP 403

### Requirement: Existing backoffice endpoints are covered
The system SHALL apply auditing to the endpoints delivered by earlier changes, so that no
previously built path escapes the record.

#### Scenario: Every data-bearing admin endpoint audits
- **WHEN** the audit coverage is verified
- **THEN** every administrative endpoint that returns another person's data or produces a file SHALL be shown to write an audit record
- **AND** an endpoint added without auditing SHALL be detectable as such

