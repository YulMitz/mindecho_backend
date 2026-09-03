# Frontend Impact Log

Every DB schema or API change from commit `8be262e` onward that the frontend needs to know
about. Backend and frontend are in the same repo but move independently; this file is the
handover surface between them.

**Maintenance rule:** any change that adds, removes, or alters an API endpoint, a response
shape, or a Prisma model that reaches the API MUST add an entry here in the same branch as
the change. An entry is not optional documentation — it is part of the definition of done.

Baseline: `8be262e` — *chore: tune chat prompts, add dialogue style doc, ignore agent tooling*

---

## Legend

| Mark | Meaning |
|---|---|
| 🟢 | Additive. Existing frontend keeps working untouched. |
| 🟡 | Behavioural change. Existing frontend works, but something it relied on has shifted. |
| 🔴 | Breaking. Frontend code must change or it will break. |

---

## `4296413` — mark MentalHealthMetric deprecated

🟡 **`MentalHealthMetric` is on its way out. Stop building against it.**

- `POST /api/main/updateMetrics`, `POST /api/main/getMetrics`, `GET /api/main/getMetrics`
  are annotated `WAITING TO BE DEPRECATED`. They still work; do not add new callers.
- The active daily self-report path is **`DailyQuestion`**, written via the daily-questions
  endpoints and read by `GET /trends`.
- Why: `MentalHealthMetric.userId` is a bare string with no foreign key, and the same user can
  write unlimited rows for one day. `DailyQuestion` has a proper relation and
  `@@unique([userId, entryDate])`.
- No schema change. No removal date set — do not assume these endpoints vanish soon, but do
  not depend on them either.

**Frontend action:** if any screen still posts to `updateMetrics`, plan its migration to the
daily-questions endpoints. No urgent break.

---

## `5ba0456` / `0738348` — admin metrics view (C1)

🟢 **Three new admin endpoints, plus one previously disabled route switched back on.**

New, all under `authenticate + requireAdmin`:

| Method | Path | Returns |
|---|---|---|
| GET | `/api/admin/users/:userId/daily-questions` | Paginated `DailyQuestion` records, newest first. Query: `from`, `to`, `page`, `pageSize`. |
| GET | `/api/admin/users/:userId/scale-sessions` | `ScaleSession` records with scale code, name, `totalScore`, `createdAt`. Query: `scaleCode`, `from`, `to`, `includeAnswers`. |
| GET | `/api/admin/scales` | Scale catalogue with question counts. |

Re-enabled:

| Method | Path | Note |
|---|---|---|
| GET | `/api/main/scales/:code/questions` | Was commented out. Requires `authenticate`. Returns questions ordered by `order`, with `text` and `isReverse`. 404 on unknown code. |

**Conventions established here, and they apply to everything after:**

- All timestamps leave the API as **ISO-8601 UTC**. Rendering to Asia/Taipei is the
  frontend's job. Do not expect pre-formatted local strings.
- **Daily self-reports and psychological questionnaires are different things and must stay
  visually separate.** `DailyQuestion` is the five-item daily check-in
  (physical/mental/emotion/sleep/diet, all `Int`). `Scale`/`ScaleSession` are the formal
  instruments — PHQ-9, GAD-7, BSRS-5, RFQ-8. Never merge them into one series or one chart.
- Unknown user → 404. A user who exists but has no records → 200 with an empty list.
  These are deliberately different; do not collapse them in the UI.

No schema change. No existing endpoint altered.

---

## `c6e6d36` — rename `test-frontend/` → `dev-frontend/`

🟡 **Source directory renamed. The public URL did not change.**

- `test-frontend/` is now `dev-frontend/`. Package name is `mindecho-dev-frontend`.
- **Unchanged on purpose:** the public path stays `/testWebpage/chatbot/`, the nginx config
  was not touched, and `vite.config.js` still has `base: '/testWebpage/chatbot/'`.
- `docker-compose.prod.yml` bind-mount source is now `./dev-frontend/dist`; the container-side
  path is unchanged.

**Frontend action:** update local paths, scripts, and editor bookmarks. Rebuild
`dev-frontend/dist` before any deployment — `dist/` is gitignored, so a fresh clone or a merge
does not bring it along, and the prod nginx serves that directory directly.

⚠️ A future `admin-frontend/` for external practitioners is planned. `dev-frontend/` remains
the developer-team app.

---

## `057d678` — admin data export (C2)

🟢 **Four new export endpoints. All artifacts are generated server-side.**

| Method | Path | Produces |
|---|---|---|
| GET | `/api/admin/users/:userId/metrics/export.xlsx` | One user's workbook. Query: `from`, `to`. |
| POST | `/api/admin/export/metrics.xlsx` | Multi-user workbook. Body: `{ userIds[], from?, to? }`. |
| GET | `/api/admin/sessions/:sessionId/export.txt` | One session transcript. |
| POST | `/api/admin/export/sessions` | ZIP of transcripts. Body: `{ userId, sessionIds[] }`. |

**Things the frontend has to get right:**

- Responses are **binary streams**, not JSON. Read the filename from `Content-Disposition`;
  do not construct it client-side.
- **On a non-OK response, do not save the body as a file.** It is an error payload, and
  writing it to disk produces a corrupt download that looks like a successful one.
- Invalid batch requests return **400 with zero file bytes** — empty list, unknown user id,
  a `sessionId` not owned by the given `userId`, or exceeding the batch limit. There are no
  partial files by design.
- Transcript exports contain **every** message in the session. The paginated chat view
  truncates at `MAX_MESSAGES_PER_SESSION`; exports deliberately do not.
- Workbooks separate daily self-reports and questionnaires into different worksheets, and the
  first column of every row is the timestamp.

New production dependencies: `exceljs ^4.4.0`, `archiver ^8.0.0` (backend only).

No schema change.

---

## `admin-roles-and-orgs` (C3) — organizations and staff boundary

🔴 **Shipped backend boundary; the frontend assumptions below are now active.**

🔴 **`requireAdmin` becomes `requireDev`.** The developer-only guard is renamed throughout,
and authorization moves from the `ADMIN_USERNAMES` environment allowlist to a role stored in
the database. The URL namespace `/api/admin/**` is unchanged — "admin" stays a path prefix,
while `dev` and `staff` carry the privilege meaning.

🔴 **A second account population appears.** `StaffAccount` — external practitioners from
school counselling offices and community units — is a separate table from `User`, with its
own login, its own middleware, and short-lived access tokens plus refresh tokens. Ordinary
user tokens keep their 30-day lifetime but now carry `accountClass=user` and
`tokenType=access`; previously minted classless tokens are invalid.

🔴 **Existing admin endpoints become caller-dependent.** For a developer, responses are
unchanged. For a practitioner, the same endpoint returns only their own organization's
people, with `name`, `email`, `nickname`, `avatar`, and `dateOfBirth` removed and replaced by
a stable pseudonym. Any frontend that assumes `user.name` is always present will break.

🔴 **Chat is developer-only.** Practitioners get 403 on all chat endpoints and on transcript
and archive exports.

🟡 **Schema additions:** `Organization`, `StaffAccount`, `StaffRefreshToken`, and a nullable
`User.organizationId`. Additive, but the response shapes above change.

**Frontend action:** stop assuming identifying fields are always present in
admin responses, and treat the audience of each admin screen as an explicit decision. A
separate `admin-frontend/` is planned for practitioners; `dev-frontend/` stays developer-only.
Staff endpoints are `/api/staff-auth/login`, `/refresh`, and `/logout`. Staff access lasts one
hour and refresh lasts 30 days. `admin-frontend/` remains out of scope.

---

## `practitioner-onboarding` (C4) — admission, audit, and assignment

🟢 **Practitioner onboarding and the practitioner web application are now active.**

- Public: `GET /api/staff/organizations`, `POST /api/staff/applications`.
- Developer review: `GET /api/admin/applications`, approve/reject endpoints, and practitioner
  deactivation. Approval returns a generated initial password exactly once for out-of-band
  delivery.
- Developer assignment: organization list/create, single and atomic bulk user assignment,
  and join-code rotation under `/api/admin/**`.
- User self-service: `POST /api/user/join-organization`.
- Accountability: `GET /api/admin/audit-log` supports actor, subject, organization, and date
  filters. Data reads and exports are recorded before delivery.

The new `admin-frontend/` is served at `/adminWebpage/`, has no chat routes, and stores
credentials under `mindecho_admin_` keys (`mindecho_admin_access_token` and
`mindecho_admin_refresh_token`). The developer app continues to use `mindecho_token`; these
keys must stay distinct because both applications are same-origin.

`dev-frontend/` gains application review, organization/assignment management, and audit-log
screens. Its Vite base and `/testWebpage/chatbot/` public path are unchanged.
