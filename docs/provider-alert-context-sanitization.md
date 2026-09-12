# Provider alert-context sanitization contract

OpenSpec change: `improve-inference-availability-reliability` (section 4 exception
work) and `catch-errors-from-llm-providers` (`llm-provider-error-observability`).

This documents exactly which structured provider-error fields are sanitized —
and *how* — before they reach a Discord alert context, on both the provider-error
path (`src/middleware/errorHandler.js` `buildProviderErrorContext`) and the
non-blocking selector-warning path (`src/utils/llm.js` `generateResponse`).

The primary gate is the Python normalizer
(`inference/src/provider_errors.py`). The Node-side sanitizers
(`src/utils/llm.js`) are defense-in-depth: they re-apply the contract in case the
inference service is bypassed, downgraded, or the structured-error contract
drifts.

## Field-by-field contract

| Field | Treatment | Sanitizer | On violation |
|-------|-----------|-----------|--------------|
| `provider` | **Closed allowlist** — canonicalised against a fixed set (`GEMINI`, `ANTHROPIC`). No external string can pass through; only one of our own constants. | `sanitizeProvider` | → `null` |
| `model` | **Closed allowlist** — accepted only if it appears in the configured `KNOWN_MODELS` set (compiled defaults + the same `*_MODEL_NAME` / `RAG_LLM_MODEL_*` env vars the inference service reads). | `sanitizeModel` | → `null` |
| `category` | **Closed vocabulary** — restricted to the fixed category enum from `inference/src/provider_errors.py`. | `sanitizeErrorCategory` | → `'unknown'` |
| `providerCode` | **Accepted arbitrary safe structured identifier** (see below). NOT a closed allowlist, NOT a semantic secret detector. | `sanitizeProviderCode` | → `null` only if not identifier-shaped or known-secret-prefixed |
| `providerStatusCode` | Provider-supplied value copied through as-is (`detail.status_code ?? null`). On the provider-error path it is NOT coerced to a number, range-checked, or asserted to be scalar — any non-nullish JSON value (including arrays/objects) is forwarded and JSON-serialized into the alert. See "phase / providerStatusCode" below for the accepted raw-value risk. | — | — |
| `phase` | Path-dependent. On the **selector-warning** path it is a hard-coded internal label (`knowledge_selection`, `src/utils/llm.js`). On the **provider-error** path it is derived from the external body (`detail.phase || 'generation'`, `src/utils/llm.js` `buildInferenceError`): falsy values (`false`, `0`, `''`, `NaN`) collapse to `'generation'`, and only a surviving truthy JSON value (string, array, object) is forwarded unchanged by `errorHandler.js`. It is NOT guaranteed to be one of our own labels. See "phase / providerStatusCode" below. | — | — |

## Why `providerCode` is not closed-allowlisted (Mulkooo's decision B)

Provider codes are an **open, provider-defined space**: `INVALID_ARGUMENT`,
`PERMISSION_DENIED`, `rate_limit_error`, `rpc:UNAVAILABLE`, `error-001`, and new
codes providers introduce over time. Enumerating them into a closed allowlist is
neither possible nor desirable — a legitimate new provider code would be silently
dropped from alert context, degrading observability for no security benefit.

Mulkooo's decision B (from reviewer card `t_691b9cf5`) is therefore:

> `providerCode` MAY remain an **arbitrary safe structured identifier**. It is
> **not** treated as secret-bearing free text, and it is **not** covered by the
> closed-vocabulary sanitization guarantee that applies to
> `provider` / `model` / `category`.

### The guarantee `providerCode` DOES carry

`sanitizeProviderCode` is a **structural safety filter** — a shape/length +
known-prefix check, **not** a closed vocabulary and **not** a semantic secret
detector. A value is accepted only if it is:

1. A single identifier-shaped token: leading/trailing whitespace is trimmed
   first, then the trimmed value must match `^[A-Za-z0-9_.:-]{1,40}$` (ASCII
   alphanumerics plus `_.:-`, 1–40 chars). Because that charset excludes
   whitespace, a token with **internal** whitespace or newlines is rejected; a
   value that is *only* leading/trailing whitespace around an otherwise valid
   identifier is canonicalized (trimmed) and accepted, AND
2. Not beginning with a **known** secret/credential prefix (`sk-`, `sk_`, `pk-`,
   `ghp_`, `xoxb-`, `eyj`, `bearer`, `basic`, `token`, `key-`, `api-`, `aws_`,
   `akia`, …).

Everything else becomes `null`. This bounds the field to short identifier-shaped
strings, so a poisoned or drifted inference response cannot smuggle multi-line
payloads, Authorization headers, JWTs, or values carrying a **known** credential
prefix into the Discord alert context.

What it deliberately does **not** guarantee:

- That `providerCode` is one of a fixed set of our own constants — a safe
  identifier such as `server_error` or `SOME_NEW_PROVIDER_CODE` passes by design.
- That the value contains **no secret or user content**. The filter judges
  *shape*, *length*, and *known prefixes* only — it cannot judge the semantics of
  an identifier-shaped string. A ≤40-char token with an UNKNOWN prefix (a short
  password like `hunter2`, a user fragment shaped like `DIARY_ENTRY`) is
  identifier-shaped and therefore passes through verbatim. This does **not**
  satisfy an absolute "SHALL NOT include credentials/user content" claim; it is
  a bounded-shape filter with an accepted residual (below).

## phase / providerStatusCode — path-dependent, not guaranteed derived/numeric

The field table above is deliberately precise about these two fields because
they are **not** uniformly sanitized:

- **Selector-warning path** (`src/utils/llm.js` `generateResponse`): `phase` is
  the hard-coded literal `'knowledge_selection'`, and `providerStatusCode` is
  `sw.status_code ?? null` from the (already Python-normalized) selector warning.
- **Provider-error path** (`src/utils/llm.js` `buildInferenceError` →
  `src/middleware/errorHandler.js` `buildProviderErrorContext`): `phase` is
  `detail.phase || 'generation'` and `providerStatusCode` is
  `detail.status_code ?? null`, both derived from the external structured-error
  body: `phase` collapses falsy values (`false`, `0`, `''`, `NaN`) to
  `'generation'` via `|| 'generation'` and only forwards a surviving truthy
  value, while `providerStatusCode` forwards any non-nullish value verbatim.
  The surviving values are **not** coerced to a numeric type, range-checked, or
  restricted to an internal enum before entering the Discord alert.

Accepted residual for these fields: a party able to forge the inference
structured-error body can place a **truthy** (identifier-length-unbounded)
value in `phase` — falsy values (`false`, `0`, `''`, `NaN`) collapse to
`'generation'` via `|| 'generation'` — and any **non-nullish** JSON value
(string, number, array, or object) in `providerStatusCode` via `?? null`, and
the surviving value will be JSON-serialized into the alert. This is accepted under option B for the same reasons
as `providerCode` (internal dev-team audience, diagnostic value of preserving
provider-reported phase/status). The Python normalizer is the primary gate that
produces well-formed values on the real production path; the Node side does not
add a closed-vocabulary/numeric guard here. If a future change needs a hard
numeric/enum guarantee, that requires coercing `phase` to a closed enum and
`status_code` to an int on the provider-error path (with tests), which is out of
scope for this section-4 narrow fix.

## Residual risk (accepted)

- **`providerCode` unknown-prefix leakage.** A provider (or a party able to
  forge the inference structured-error body) can place a ≤40-char,
  identifier-shaped, non-known-secret-prefixed token in `providerCode`, and it
  will appear verbatim in the Discord alert — **even if that token is itself a
  short credential or a fragment of user content**. The filter cannot detect
  this: it only blocks non-identifier shapes and enumerated known prefixes. This
  is accepted: the alert audience is the internal dev team, the value is bounded
  to a short single-token identifier, and provider codes are intended to be
  operator-legible. It is **not** claimed to be a guarantee that no credential or
  user content can ever appear.
- **`providerStatusCode` / `phase` raw values.** On the provider-error path
  both are copied from the external body without numeric/enum/scalar
  validation, but with different null-coalescing semantics:
  - `providerStatusCode` uses `?? null` (`llm.js:42,351`), so **every
    non-nullish** JSON value — including arrays and objects — is preserved and
    JSON-serialized into the alert; only `null`/`undefined` become `null`.
  - `phase` uses `|| 'generation'` (`llm.js:41,350`), so any **falsy** value
    (`false`, `0`, `''`, `NaN`) collapses to `'generation'`; only **truthy**
    JSON values (including arrays and objects) are preserved verbatim.
  Accepted for the same audience/diagnostic reasons.
