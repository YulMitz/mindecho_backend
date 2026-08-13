# admin-metrics-visibility Specification

## Purpose
TBD - created by archiving change admin-metrics-view. Update Purpose after archive.
## Requirements
### Requirement: Admins can read a user's daily self-reports
The system SHALL expose a user's `DailyQuestion` records to authenticated admin users, in
reverse-chronological order, with their stored timestamps preserved.

#### Scenario: Admin lists daily reports for a user
- **WHEN** an admin requests `GET /api/admin/users/:userId/daily-questions`
- **THEN** the system SHALL return the user's daily reports ordered by `entryDate` descending
- **AND** each record SHALL include `entryDate` plus the five scores `physical`, `mental`, `emotion`, `sleep`, and `diet`
- **AND** the response SHALL include pagination metadata with `page`, `pageSize`, and a total count

#### Scenario: Admin filters daily reports by date range
- **WHEN** an admin supplies `from` and/or `to` query parameters as ISO-8601 dates
- **THEN** the system SHALL return only records whose `entryDate` falls inside the inclusive range

#### Scenario: Requested user does not exist
- **WHEN** an admin requests daily reports for a `userId` that matches no user
- **THEN** the system SHALL return HTTP 404 and SHALL NOT return an empty success payload

#### Scenario: User exists but has no daily reports
- **WHEN** an admin requests daily reports for a user who has submitted none
- **THEN** the system SHALL return HTTP 200 with an empty list and a total count of zero

### Requirement: Admins can read a user's psychological questionnaire results
The system SHALL expose a user's `ScaleSession` records, which represent completed formal
questionnaires such as PHQ-9, GAD-7, BSRS-5, and RFQ-8, distinctly from daily self-reports.

#### Scenario: Admin lists questionnaire sessions for a user
- **WHEN** an admin requests `GET /api/admin/users/:userId/scale-sessions`
- **THEN** the system SHALL return each session with its scale code, scale name, `totalScore`, and `createdAt`, ordered by `createdAt` descending

#### Scenario: Admin filters questionnaire sessions by instrument
- **WHEN** an admin supplies a `scaleCode` query parameter that matches a seeded scale
- **THEN** the system SHALL return only sessions belonging to that scale

#### Scenario: Admin filters by an unknown instrument
- **WHEN** an admin supplies a `scaleCode` query parameter that matches no seeded scale
- **THEN** the system SHALL return HTTP 400

#### Scenario: Admin requests per-question answers
- **WHEN** an admin supplies `includeAnswers=true`
- **THEN** each returned session SHALL include its answers, each carrying the question's order, the question text, the answered value, and the question's reverse-scoring flag

#### Scenario: Daily reports are not conflated with questionnaires
- **WHEN** an admin reads either endpoint
- **THEN** daily self-report data and questionnaire data SHALL be returned by separate endpoints and SHALL NOT be merged into a single combined series

### Requirement: The scale catalogue is readable by admins
The system SHALL let an admin enumerate the questionnaires configured in the system so a
client can offer instrument filters without hardcoding codes.

#### Scenario: Admin lists available scales
- **WHEN** an admin requests `GET /api/admin/scales`
- **THEN** the system SHALL return each scale's `code`, `name`, `description`, `isActive` flag, and its question count

### Requirement: Questionnaire questions are retrievable by their code
The system SHALL serve the question text for a questionnaire so that stored answers can be
rendered with meaning rather than as bare ordinals.

#### Scenario: Client fetches questions for a scale
- **WHEN** an authenticated client requests `GET /api/main/scales/:code/questions`
- **THEN** the system SHALL return the scale's questions ordered by `order`, each with its text and reverse-scoring flag

#### Scenario: Unknown scale code
- **WHEN** the requested scale code matches no scale
- **THEN** the system SHALL return HTTP 404

### Requirement: Timestamps are preserved and unambiguous
The system SHALL emit every metric timestamp in a form that identifies an exact instant, so
that exports and clinical review cannot silently shift dates across timezones.

#### Scenario: API emits timestamps
- **WHEN** any admin metrics endpoint returns a record carrying a date or time
- **THEN** that value SHALL be serialized as an ISO-8601 string in UTC

#### Scenario: UI displays timestamps
- **WHEN** the dev backoffice renders a timestamp
- **THEN** it SHALL display it in the Asia/Taipei timezone
- **AND** SHALL NOT alter the underlying value it received

### Requirement: Metrics endpoints are admin-only
The system SHALL restrict every endpoint introduced by this capability to admin users using
the backoffice's existing authorization mechanism.

#### Scenario: Non-admin attempts access
- **WHEN** an authenticated non-admin user requests any admin metrics endpoint
- **THEN** the system SHALL return HTTP 403 and SHALL NOT disclose whether the requested user exists

#### Scenario: Unauthenticated attempt
- **WHEN** an unauthenticated request reaches any admin metrics endpoint
- **THEN** the system SHALL return HTTP 401

### Requirement: The deprecated metric model is excluded
The system SHALL NOT surface `MentalHealthMetric` data through this capability.

#### Scenario: Deprecated model is not exposed
- **WHEN** any endpoint in this capability builds its response
- **THEN** it SHALL read only from `DailyQuestion`, `ScaleSession`, `ScaleAnswer`, `Scale`, and `ScaleQuestion`
- **AND** SHALL NOT query `MentalHealthMetric`

