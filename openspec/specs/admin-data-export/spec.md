# admin-data-export Specification

## Purpose
TBD - created by archiving change admin-data-export. Update Purpose after archive.
## Requirements
### Requirement: Exports are generated on the server
The system SHALL produce every export artifact on the server, behind the same authorization
used by the corresponding read endpoints, so that access rules apply to downloads exactly as
they apply to API responses.

#### Scenario: Export is requested by an admin
- **WHEN** an admin requests any export endpoint
- **THEN** the system SHALL build the file server-side from a database query and stream it in the response

#### Scenario: Non-admin requests an export
- **WHEN** an authenticated non-admin user requests any export endpoint
- **THEN** the system SHALL return HTTP 403 and SHALL NOT emit any file content

#### Scenario: Unauthenticated request for an export
- **WHEN** an unauthenticated request reaches any export endpoint
- **THEN** the system SHALL return HTTP 401

#### Scenario: Export reads the same data as the view
- **WHEN** an export is generated for a given user and date range
- **THEN** its rows SHALL be derived from the same service functions that serve the corresponding JSON endpoints, and SHALL NOT be assembled from a separate query path

### Requirement: A user's metrics export as an Excel workbook
The system SHALL export one user's mental-health data as an `.xlsx` workbook that separates
daily self-reports from psychological questionnaires.

#### Scenario: Admin exports one user's metrics
- **WHEN** an admin requests `GET /api/admin/users/:userId/metrics/export.xlsx`
- **THEN** the system SHALL respond with content type `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
- **AND** SHALL set a `Content-Disposition` attachment filename containing the user identifier and the generation date

#### Scenario: Workbook separates the two data kinds
- **WHEN** a metrics workbook is generated
- **THEN** it SHALL contain a worksheet of daily self-reports and a separate worksheet of questionnaire results
- **AND** SHALL NOT merge the two kinds into a single worksheet

#### Scenario: Every row carries its timestamp first
- **WHEN** any worksheet row is written
- **THEN** its first column SHALL be the record's timestamp
- **AND** that timestamp SHALL be rendered in the Asia/Taipei timezone in a form Excel recognizes as a date-time

#### Scenario: Questionnaire answers are included
- **WHEN** the questionnaire worksheet is written
- **THEN** each row SHALL include the timestamp, scale code, scale name, and total score

#### Scenario: Date range narrows the export
- **WHEN** an admin supplies `from` and/or `to` query parameters
- **THEN** the workbook SHALL contain only records inside the inclusive range

#### Scenario: User has no data in range
- **WHEN** the selected range contains no records
- **THEN** the system SHALL still return a valid workbook whose worksheets contain only their header rows

#### Scenario: Unknown user
- **WHEN** the requested user does not exist
- **THEN** the system SHALL return HTTP 404 and SHALL NOT return a file

### Requirement: Multiple users' metrics export as one workbook
The system SHALL support exporting several users' metrics in a single workbook so that
cohort-level analysis does not require downloading files one at a time.

#### Scenario: Admin exports a batch of users
- **WHEN** an admin posts a list of `userIds` and an optional date range to `POST /api/admin/export/metrics.xlsx`
- **THEN** the system SHALL return one workbook covering all requested users
- **AND** every row SHALL carry the identifier of the user it belongs to

#### Scenario: Batch contains an unknown user
- **WHEN** any requested `userId` matches no user
- **THEN** the system SHALL return HTTP 400 naming the unknown identifiers and SHALL NOT return a partial file

#### Scenario: Empty selection
- **WHEN** the request contains an empty `userIds` list
- **THEN** the system SHALL return HTTP 400

#### Scenario: Batch size is bounded
- **WHEN** the number of requested users exceeds the configured maximum
- **THEN** the system SHALL return HTTP 400 stating the limit, rather than attempting an unbounded export

### Requirement: A chat session exports as a plain-text transcript
The system SHALL export a single chat session as a human-readable text file.

#### Scenario: Admin downloads one session
- **WHEN** an admin requests `GET /api/admin/sessions/:sessionId/export.txt`
- **THEN** the system SHALL respond with content type `text/plain; charset=utf-8`
- **AND** SHALL set a `Content-Disposition` attachment filename derived from the session identifier

#### Scenario: Transcript carries a header
- **WHEN** a transcript is generated
- **THEN** it SHALL begin with a header block stating the session identifier, session title, the owning user identifier, the chatbot type, the provider, the session creation time, and the message count

#### Scenario: Each message is attributed and timestamped
- **WHEN** a message is written into a transcript
- **THEN** it SHALL appear with its timestamp in the Asia/Taipei timezone and a speaker label distinguishing the user from the assistant
- **AND** messages SHALL appear in ascending chronological order

#### Scenario: Transcript is complete
- **WHEN** a session contains more messages than the backoffice list view displays
- **THEN** the transcript SHALL contain every message of the session, without the truncation applied to the paginated view

#### Scenario: Unknown session
- **WHEN** the requested session does not exist
- **THEN** the system SHALL return HTTP 404

### Requirement: Multiple sessions export as one archive
The system SHALL let an admin select several of a user's sessions and download them together
in a single archive.

#### Scenario: Admin downloads selected sessions
- **WHEN** an admin posts a `userId` and a list of `sessionIds` to `POST /api/admin/export/sessions`
- **THEN** the system SHALL respond with a ZIP archive containing one text file per requested session
- **AND** each entry SHALL follow the single-session transcript format

#### Scenario: Archive entries are distinctly named
- **WHEN** the archive is assembled
- **THEN** each entry filename SHALL include the session's creation date and its identifier, so that no two entries collide

#### Scenario: A requested session does not belong to the user
- **WHEN** any requested `sessionId` is not owned by the given `userId`
- **THEN** the system SHALL return HTTP 400 and SHALL NOT return a partial archive

#### Scenario: Empty selection
- **WHEN** the request contains an empty `sessionIds` list
- **THEN** the system SHALL return HTTP 400

#### Scenario: Selection size is bounded
- **WHEN** the number of requested sessions exceeds the configured maximum
- **THEN** the system SHALL return HTTP 400 stating the limit

### Requirement: The backoffice offers selection and download controls
The system SHALL let a backoffice user trigger every export from the interface without
constructing URLs by hand.

#### Scenario: Selecting several sessions
- **WHEN** an admin views a user's chat sessions
- **THEN** each session SHALL offer a selection control, and a download action SHALL export exactly the selected sessions

#### Scenario: Nothing is selected
- **WHEN** no session is selected
- **THEN** the download action SHALL be unavailable rather than issuing an empty request

#### Scenario: Downloading metrics from the view
- **WHEN** an admin views a user's metrics with a date range applied
- **THEN** a download action SHALL export a workbook covering that same user and range

#### Scenario: Export failure is reported
- **WHEN** an export request fails
- **THEN** the interface SHALL surface an error to the user and SHALL NOT save a file containing the error response

### Requirement: Exports never include the deprecated metric model
The system SHALL exclude `MentalHealthMetric` from every export artifact.

#### Scenario: Workbook contents are bounded
- **WHEN** any metrics workbook is generated
- **THEN** it SHALL draw only on `DailyQuestion`, `ScaleSession`, `ScaleAnswer`, `Scale`, and `ScaleQuestion`
- **AND** SHALL NOT query `MentalHealthMetric`

