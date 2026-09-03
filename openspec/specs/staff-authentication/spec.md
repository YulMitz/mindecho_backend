# staff-authentication Specification

## Purpose
TBD - created by archiving change admin-roles-and-orgs. Update Purpose after archive.
## Requirements
### Requirement: Practitioner accounts are separate from ordinary users
The system SHALL store practitioner accounts in a store distinct from ordinary application
users, so that the two populations cannot be conflated by a query, a lookup, or a middleware.

#### Scenario: A practitioner account is recorded
- **WHEN** a practitioner account exists
- **THEN** it SHALL carry its own identifier, login address, credential, display name, job title, an active flag, and a required organization association

#### Scenario: Practitioner credentials do not authenticate as a user
- **WHEN** practitioner credentials are presented to the ordinary user login endpoint
- **THEN** authentication SHALL fail

#### Scenario: User credentials do not authenticate as a practitioner
- **WHEN** ordinary user credentials are presented to the practitioner login endpoint
- **THEN** authentication SHALL fail

#### Scenario: A practitioner must belong to an organization
- **WHEN** a practitioner account is created without an organization
- **THEN** the system SHALL reject the creation

### Requirement: Practitioner sessions use short-lived access tokens with refresh
The system SHALL issue practitioners a short-lived access token together with a longer-lived
refresh token, so that access can be withdrawn without waiting for a long expiry to elapse.

#### Scenario: Practitioner logs in
- **WHEN** a practitioner authenticates successfully
- **THEN** the system SHALL issue an access token whose lifetime is measured in hours, and a separate refresh token

#### Scenario: Access token expires
- **WHEN** an expired access token is presented
- **THEN** the system SHALL return HTTP 401 and SHALL NOT serve the request

#### Scenario: Refresh token is exchanged
- **WHEN** a valid, unrevoked refresh token is presented to the refresh endpoint
- **THEN** the system SHALL issue a new access token

#### Scenario: Refresh is refused for a deactivated account
- **WHEN** a refresh token is presented for a practitioner whose account or organization has been deactivated
- **THEN** the system SHALL refuse the refresh and SHALL return HTTP 401

#### Scenario: Refresh token is revoked
- **WHEN** a practitioner logs out, or a developer revokes their access
- **THEN** the stored refresh token SHALL be invalidated
- **AND** subsequent refresh attempts with it SHALL return HTTP 401

#### Scenario: Refresh token is not accepted as an access token
- **WHEN** a refresh token is presented as the credential on a data endpoint
- **THEN** the system SHALL return HTTP 401

#### Scenario: Ordinary user sessions are unchanged
- **WHEN** an ordinary user authenticates
- **THEN** the system SHALL issue a token of the same form and lifetime as before this change

### Requirement: Token type is explicit and non-interchangeable
The system SHALL mark every issued token with the account class it belongs to, and SHALL
refuse a token presented outside its class.

#### Scenario: Staff token is presented to a user endpoint
- **WHEN** a staff access token is presented to an endpoint that authenticates ordinary users
- **THEN** the system SHALL return HTTP 401

#### Scenario: User token is presented to a staff endpoint
- **WHEN** an ordinary user token is presented to an endpoint that authenticates practitioners
- **THEN** the system SHALL return HTTP 401

#### Scenario: A token without a class marker is rejected
- **WHEN** a token lacking an account class marker is presented to a practitioner endpoint
- **THEN** the system SHALL return HTTP 401

### Requirement: Staff authentication is structurally unable to satisfy the developer check
The system SHALL keep the authenticated practitioner in a request property distinct from the
one the developer authorization check inspects, so that a practitioner cannot obtain developer
privileges through a configuration mistake.

#### Scenario: Staff authentication populates its own request property
- **WHEN** practitioner authentication succeeds
- **THEN** the system SHALL populate the request's staff property
- **AND** SHALL leave the request's user property unset

#### Scenario: A practitioner address present in the developer allowlist grants nothing
- **WHEN** a practitioner's login address is also present in the developer allowlist and that practitioner requests a developer-only endpoint
- **THEN** the system SHALL return HTTP 403
- **AND** the outcome SHALL follow from the request carrying no authenticated user, not from an address comparison

### Requirement: Developer authorization is recorded in the database
The system SHALL determine developer privilege from a role stored with the account, rather
than from an environment-provided list of addresses.

#### Scenario: Guard naming is unified
- **WHEN** the developer guard is referenced anywhere in the source
- **THEN** it SHALL be named for the developer role rather than for the `admin` URL prefix
- **AND** no identifier expressing a privilege concept SHALL use the word `admin`, which remains reserved for the deployed URL namespace

#### Scenario: Account carries a developer role
- **WHEN** an authenticated account whose stored role is developer requests a developer-only endpoint
- **THEN** the system SHALL permit the request

#### Scenario: Account carries no developer role
- **WHEN** an authenticated account without the developer role requests a developer-only endpoint
- **THEN** the system SHALL return HTTP 403

#### Scenario: Bootstrap escape hatch
- **WHEN** no account in the system holds the developer role
- **THEN** the system SHALL fall back to the environment allowlist so that the first developer can be established
- **AND** SHALL record that the fallback was used

### Requirement: Every admin route declares its access class
The system SHALL make each administrative route's audience explicit, so that a newly added
route cannot default to being reachable by practitioners.

#### Scenario: A route is developer-only
- **WHEN** a practitioner requests a route classed as developer-only
- **THEN** the system SHALL return HTTP 403

#### Scenario: A route omits its access class
- **WHEN** an administrative route is registered without an access class
- **THEN** it SHALL be treated as developer-only

