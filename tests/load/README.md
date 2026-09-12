# Load harness — inference availability & reliability

k6 load harness for the OpenSpec change `improve-inference-availability-reliability`.
It drives the backend chat-submission endpoint against the **test** stack. The
stack wires **k6 → backend → real inference → mock provider**: the mock stands in
at the **provider boundary** (Anthropic Messages API), BEHIND the real inference
service, so every request exercises the section 1–3 instrumentation (correlation
id, semaphore, retry, cancel, metrics) instead of bypassing it. It uses **no live
provider keys** — the inference Anthropic client is pointed at the mock via
`ANTHROPIC_BASE_URL`, and the mock injects latency/429/5xx deterministically.

> Topology (design.md request path):
>
> ```
> k6 → backend  POST /api/chat/sessions/:id/messages   (BASE_URL, default :3000)
>    → inference /generate   semaphore · retry · cancel · metrics · request-id
>    → mock-provider  POST /v1/messages   (Anthropic contract, fault injection)
> ```
>
> Sessions must be created with `provider: "anthropic"` so the request routes
> through the mocked Anthropic provider (see the seed step below).

> Hard rule (see `AGENTS.md`): never run `docker-compose.dev.yml` or
> `docker-compose.prod.yml`. Only `docker-compose.test.yml` is allowed, and only
> its `load` profile brings up the mock provider.

## Layout

```
tests/load/
  common.js                 shared helpers (submit, classify, uuid, config)
  mock-provider/            zero-dependency HTTP mock of /generate (tasks 3.1/3.2)
    server.js
    injector.js
  mock-provider.test.js     Vitest unit test for the injector (deterministic seed)
  s1-normal.js              S1  20 sessions, 1 msg/30s, 10 min
  s2-target.js              S2  100 sessions (the 100-session target)
  s3-overload-ramp.js       S3  ramp 100 -> 300
  s4-provider-429.js        S4  provider 429 injection
  s5-provider-5xx.js        S5  provider 5xx injection
  s6-provider-slow.js       S6  provider slow (30s / 90s / 180s tiers)
  s7-client-disconnect.js   S7  client disconnect at 60s + resend
  s8-duplicate-submit.js    S8  duplicate submit (2s apart and concurrent)
  baselines/                recorded baseline runs + section-8 decisions
```

## Prerequisites

- **k6** (`k6 version`). Any recent k6 works.
  - Pitfall: a **snap-packaged** k6 cannot read scripts under `/tmp` (snap gets a
    private `/tmp`) or under paths outside `$HOME`. If you run from a `/tmp`
    worktree, copy `tests/load/*.js` into a dir under your real `$HOME` before
    `k6 inspect` / `k6 run`, or install the non-snap k6 binary.
- The **test stack** with the mock provider (`load` profile) up.
- A **seeded chat session** and an **auth token** for the `authenticate`
  middleware — the endpoint is `POST /api/chat/sessions/:id/messages` and requires
  a bearer token. Without them, requests 401 and the run only measures the
  rejection path.

## 1. Bring up the test stack (backend + inference + mock provider)

```bash
# The `load` profile brings up the full harness stack — backend, real
# inference, mock provider — plus postgres. Everything is OFF by default, so
# existing integration tests (`npm run test:integration`, no `--profile load`)
# are unaffected. NO live provider keys are used: inference talks Anthropic to
# the mock via ANTHROPIC_BASE_URL.
docker compose -f docker-compose.test.yml --profile load up -d --build --wait

# Health checks:
curl -s localhost:3000/api/alive          # backend up
curl -s localhost:9099/health             # -> {"status":"ok"} (mock provider)
```

Tune fault injection with `MOCK_PROVIDER_*` env vars (read by the container,
see `tests/load/mock-provider/server.js`):

| Env var                    | Meaning                                  | Default |
|----------------------------|------------------------------------------|---------|
| `MOCK_PROVIDER_SEED`       | PRNG seed (deterministic runs)           | `1`     |
| `MOCK_PROVIDER_RATE_429`   | P(HTTP 429) in [0,1]                      | `0`     |
| `MOCK_PROVIDER_RATE_5XX`   | P(HTTP 5xx) in [0,1]                      | `0`     |
| `MOCK_PROVIDER_STATUS_5XX` | which 5xx to inject                      | `503`   |
| `MOCK_PROVIDER_LATENCY_MS` | fixed base latency per response          | `0`     |
| `MOCK_PROVIDER_JITTER_MS`  | uniform extra latency in [0, jitter)     | `0`     |

Set them in the shell before `up`, e.g. `MOCK_PROVIDER_RATE_5XX=0.3 docker
compose -f docker-compose.test.yml --profile load up -d`.

## 2. Seed an auth token and distinct sessions

The scripts read `AUTH_TOKEN` plus either a single `SESSION_ID` or a
comma-separated `SESSION_IDS`. The multi-session scenarios (S1 = 20, S2 = 100)
need one seeded session **per VU** so they actually create 20 / 100 distinct
sessions instead of hammering one row — seed a list and pass `SESSION_IDS`.
Sessions must be created with `provider: "anthropic"` so the request routes
through the mocked Anthropic provider.

```bash
# Register + login a throwaway test user.
TOKEN=$(curl -s -X POST localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"loadtest@example.com","password":"loadtest"}' | jq -r .token)

# Seed N distinct sessions and collect their ids as a comma-separated list.
# Use N=20 for S1, N=100 for S2 (match the scenario's VU count).
N=20
SESSION_IDS=$(for i in $(seq 1 $N); do \
  curl -s -X POST localhost:3000/api/chat/sessions \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"chatbotType":"CBT","provider":"anthropic"}' | jq -r .id; \
  done | paste -sd, -)
echo "$SESSION_IDS"   # id1,id2,...,idN
```

For a quick smoke run a single `SESSION_ID` still works (every VU shares it).

## 3. Run a scenario

```bash
BASE=http://localhost:3000
# Multi-session scenarios (S1/S2): pass the seeded id list so each VU posts to
# its own session (20 distinct for S1, 100 for S2).
k6 run -e BASE_URL=$BASE -e AUTH_TOKEN=$TOKEN -e SESSION_IDS=$SESSION_IDS \
  tests/load/s1-normal.js

# Single-session smoke: SESSION_ID still works (every VU shares one session).
# k6 run -e BASE_URL=$BASE -e AUTH_TOKEN=$TOKEN -e SESSION_ID=$SOME_ID \
#   tests/load/s1-normal.js
```

Per-scenario notes:

| Scenario | Extra env / mock config                                             |
|----------|---------------------------------------------------------------------|
| S1       | mock provider default (no faults)                                   |
| S2       | mock provider default (no faults) — the 100-session target          |
| S3       | mock provider default — measures overload/admission (503 + Retry-After) |
| S4       | `MOCK_PROVIDER_RATE_429=0.3` on the mock container                  |
| S5       | `MOCK_PROVIDER_RATE_5XX=0.3` on the mock container                  |
| S6       | `MOCK_PROVIDER_LATENCY_MS=30000` / `90000` / `180000`; `-e LATENCY_TIER=90s` |
| S7       | `MOCK_PROVIDER_LATENCY_MS=180000` so the request is in flight at 60s |
| S8       | mock provider default (no faults)                                   |

Validate a script without running it:

```bash
k6 inspect tests/load/s1-normal.js
```

## 4. Recording a baseline

A baseline captures the **submitted-vs-completed reconciliation** and the
**duplicate / orphan** counts for a set of scenarios. Save each as
`tests/load/baselines/<YYYY-MM-DD>-<label>.md`.

1. Bring up the test stack (step 1) with the scenario's mock config.
2. Snapshot `/metrics` **before** and **after** the run so submitted/completed
   deltas can be reconciled:
   ```bash
   curl -s localhost:3000/metrics > /tmp/before.prom   # internal metrics route
   k6 run ... tests/load/s2-target.js | tee /tmp/s2.k6.txt
   curl -s localhost:3000/metrics > /tmp/after.prom
   ```
3. In the baseline file record: the exact command, the mock config, the raw k6
   summary, and the reconciliation table:
   - `chat_messages_submitted_total` delta vs `chat_messages_completed_total`
     delta (must reconcile — every submission reaches exactly one terminal
     outcome).
   - `chat_user_messages_persisted_total` vs `chat_model_messages_persisted_total`
     (orphan USER rows = submitted but no delivered MODEL row).
   - `chat_duplicate_submissions_total{kind}` for S8.
4. Tear down: `docker compose -f docker-compose.test.yml --profile load down -v`.

The **pre-fix baseline** (S1/S2/S6/S7/S8) is the evidence gate for section 8
(fallback / replicas / rate-limiting decisions). See
`tests/load/baselines/` for recorded runs and `decisions.md` for the gate verdicts.
