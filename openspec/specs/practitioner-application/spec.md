# practitioner-application Specification

## Purpose
TBD - created by archiving change practitioner-onboarding. Update Purpose after archive.
## Requirements
### Requirement: A person can apply to become a practitioner
The system SHALL accept applications from people seeking practitioner access, so that access
is requested through a recorded process rather than arranged privately.

#### Scenario: An application is submitted
- **WHEN** a person submits an application
- **THEN** the system SHALL record their name, contact email, job title, the organization they claim to belong to, and their stated evidence of affiliation
- **AND** SHALL place the application in a pending state

#### Scenario: Application requires an existing organization
- **WHEN** an application names an organization that does not exist or is inactive
- **THEN** the system SHALL reject the submission

#### Scenario: Duplicate pending application
- **WHEN** a person submits an application while an earlier application from the same address is still pending
- **THEN** the system SHALL refuse the second submission

#### Scenario: Application does not create access
- **WHEN** an application is pending
- **THEN** no practitioner account SHALL exist for the applicant
- **AND** the applicant SHALL NOT be able to authenticate

#### Scenario: Applying is not authenticated
- **WHEN** an application is submitted without credentials
- **THEN** the system SHALL accept it, since an applicant has no account yet

#### Scenario: Submission does not disclose existing accounts
- **WHEN** an application is submitted for an address that already has a practitioner account
- **THEN** the response SHALL NOT reveal whether that account exists

### Requirement: Only a developer may review applications
The system SHALL restrict application review to developers, so that practitioners cannot admit
one another.

#### Scenario: Developer lists applications
- **WHEN** a developer requests the application list
- **THEN** the system SHALL return applications with their state, organization, and submission time

#### Scenario: Practitioner attempts review
- **WHEN** a practitioner requests the application list or attempts to decide an application
- **THEN** the system SHALL return HTTP 403

#### Scenario: Unauthenticated review attempt
- **WHEN** an unauthenticated request reaches any review endpoint
- **THEN** the system SHALL return HTTP 401

### Requirement: Approval is the only path to a practitioner account
The system SHALL create practitioner accounts exclusively as the result of an approved
application, so that every account traces back to a recorded decision.

#### Scenario: Developer approves an application
- **WHEN** a developer approves a pending application
- **THEN** the system SHALL create a practitioner account bound to the organization named in the application
- **AND** SHALL record which developer approved it and when

#### Scenario: Approved account is usable
- **WHEN** an application has been approved
- **THEN** the applicant SHALL be able to authenticate as a practitioner and SHALL be scoped to that organization

#### Scenario: Developer rejects an application
- **WHEN** a developer rejects a pending application
- **THEN** the system SHALL record the deciding developer, the time, and a required reason
- **AND** SHALL NOT create an account

#### Scenario: A decided application cannot be decided again
- **WHEN** a developer attempts to decide an application that is already approved or rejected
- **THEN** the system SHALL refuse the operation

#### Scenario: Approval into a deactivated organization
- **WHEN** a developer approves an application whose organization has since been deactivated
- **THEN** the system SHALL refuse the approval

#### Scenario: Accounts are not created by other means
- **WHEN** a practitioner account exists
- **THEN** it SHALL be traceable to the application that produced it

### Requirement: Developers can withdraw practitioner access
The system SHALL let a developer revoke a practitioner's access, so that departure from a unit
does not leave standing access to its data.

#### Scenario: Developer deactivates a practitioner
- **WHEN** a developer deactivates a practitioner account
- **THEN** subsequent authentication attempts SHALL fail
- **AND** any outstanding refresh tokens for that account SHALL be invalidated

#### Scenario: Deactivation does not erase history
- **WHEN** a practitioner account is deactivated
- **THEN** the application that created it and the audit records of its activity SHALL remain

