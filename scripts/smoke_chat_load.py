#!/usr/bin/env python3
"""
Prod chat load / chaos smoke test.

Runs 6 scenarios against the prod backend chat endpoint for both providers
(Gemini + Anthropic), captures per-request metrics, and writes a markdown
report. Designed to validate that PR #20's structured LLM provider error
handling actually fires under realistic stress.

Requires (env in /home/mindecho_backend/.env):
  INFERENCE_TEST_ACCOUNT_EMAIL
  INFERENCE_TEST_ACCOUNT_PASSWORD
  GEMINI_TEST_SESSION_ID
  ANTHROPIC_TEST_SESSION_ID

Run:
  uv run --with httpx --with python-dotenv scripts/smoke_chat_load.py --help
  uv run --with httpx --with python-dotenv scripts/smoke_chat_load.py --dry-run
  uv run --with httpx --with python-dotenv scripts/smoke_chat_load.py            # full run
  uv run --with httpx --with python-dotenv scripts/smoke_chat_load.py --scenarios s1,s3,s4
  uv run --with httpx --with python-dotenv scripts/smoke_chat_load.py --provider gemini

Hard request cap: 300 total. Aborts if a scenario would exceed it.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import statistics
import sys
import time
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    import httpx
except ImportError:
    sys.exit("Missing dependency: httpx. Run with `uv run --with httpx ...`")

try:
    from dotenv import load_dotenv
except ImportError:
    sys.exit("Missing dependency: python-dotenv. Run with `uv run --with python-dotenv ...`")

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

BASE_URL = os.getenv("SMOKE_BASE_URL", "https://mindechoserver.com:8443")
LOGIN_PATH = "/api/auth/login"
SEND_MSG_PATH_TEMPLATE = "/api/chat/sessions/{session_id}/messages"

EMAIL = os.getenv("INFERENCE_TEST_ACCOUNT_EMAIL")
PASSWORD = os.getenv("INFERENCE_TEST_ACCOUNT_PASSWORD")
GEMINI_SESSION = os.getenv("GEMINI_TEST_SESSION_ID")
ANTHROPIC_SESSION = os.getenv("ANTHROPIC_TEST_SESSION_ID")

HARD_REQUEST_CAP = 300
REQUEST_TIMEOUT_S = 120  # generous; LLM streams can be slow

PROVIDERS = {
    "gemini": GEMINI_SESSION,
    "anthropic": ANTHROPIC_SESSION,
}

# Scenario configs
S2_WAVES = [5, 10, 15, 20]   # concurrency ramp
S3_BURST = 20                # concurrent on same session
S4_DUP_COUNT = 20            # identical msgs
S5_TOTAL = 50                # per provider
S5_INTERVAL_S = 12           # 50 * 12 = 600s = 10 min
S6_PROMPT_CHARS = 200_000    # rough; both providers should reject

REPORT_DIR = REPO_ROOT / "scripts" / "smoke_reports"
REPORT_DIR.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# Data
# ---------------------------------------------------------------------------

@dataclass
class Sample:
    scenario: str
    provider: str
    started_at: float
    latency_ms: float
    http_status: int | None
    response_snippet: str
    error: str | None
    payload_chars: int

    def ok(self) -> bool:
        return self.http_status is not None and 200 <= self.http_status < 300


@dataclass
class Plan:
    scenario: str
    provider: str
    request_count: int


# ---------------------------------------------------------------------------
# HTTP helpers
# ---------------------------------------------------------------------------

async def login(client: httpx.AsyncClient) -> str:
    r = await client.post(
        BASE_URL + LOGIN_PATH,
        json={"email": EMAIL, "password": PASSWORD},
        timeout=30,
    )
    r.raise_for_status()
    data = r.json()
    token = data.get("token")
    if not token:
        raise RuntimeError(f"Login OK but no token in response: {data}")
    return token


async def send_message(
    client: httpx.AsyncClient,
    jwt: str,
    session_id: str,
    text: str,
    scenario: str,
    provider: str,
) -> Sample:
    url = BASE_URL + SEND_MSG_PATH_TEMPLATE.format(session_id=session_id)
    headers = {"Authorization": f"Bearer {jwt}", "Content-Type": "application/json"}
    body = {"message": text}
    start = time.time()
    status: int | None = None
    snippet = ""
    error: str | None = None
    try:
        r = await client.post(url, headers=headers, json=body, timeout=REQUEST_TIMEOUT_S)
        status = r.status_code
        snippet = r.text[:300].replace("\n", " ")
    except Exception as e:
        error = f"{type(e).__name__}: {e}"
    latency_ms = (time.time() - start) * 1000
    return Sample(
        scenario=scenario,
        provider=provider,
        started_at=start,
        latency_ms=latency_ms,
        http_status=status,
        response_snippet=snippet,
        error=error,
        payload_chars=len(text),
    )


# ---------------------------------------------------------------------------
# Scenarios
# ---------------------------------------------------------------------------

async def scenario_s1(client, jwt, provider, session_id) -> list[Sample]:
    """5 sequential requests — baseline happy path."""
    out = []
    for i in range(5):
        s = await send_message(
            client, jwt, session_id,
            f"[S1 baseline #{i+1}] How are you feeling today? Just a quick check-in.",
            scenario="S1", provider=provider,
        )
        out.append(s)
    return out


async def scenario_s2(client, jwt, provider, session_id) -> list[Sample]:
    """Ramp concurrency 5→10→15→20 on same session, watch queuing vs rejection."""
    out = []
    for wave_n in S2_WAVES:
        tasks = [
            send_message(
                client, jwt, session_id,
                f"[S2 wave={wave_n} idx={i}] tell me one calming technique briefly.",
                scenario=f"S2-w{wave_n}", provider=provider,
            )
            for i in range(wave_n)
        ]
        results = await asyncio.gather(*tasks)
        out.extend(results)
        await asyncio.sleep(3)  # cool-down between waves
    return out


async def scenario_s3(client, jwt, provider, session_id) -> list[Sample]:
    """Burst 20 concurrent on same session → expect provider rate limit."""
    tasks = [
        send_message(
            client, jwt, session_id,
            f"[S3 burst idx={i}] Briefly: name one cognitive distortion.",
            scenario="S3", provider=provider,
        )
        for i in range(S3_BURST)
    ]
    return await asyncio.gather(*tasks)


async def scenario_s4(client, jwt, provider, session_id) -> list[Sample]:
    """20 identical messages concurrent — test dedup / prompt cache."""
    text = "[S4 duplicate] Give me a short grounding exercise for anxiety."
    tasks = [
        send_message(client, jwt, session_id, text, scenario="S4", provider=provider)
        for _ in range(S4_DUP_COUNT)
    ]
    return await asyncio.gather(*tasks)


async def scenario_s5(client, jwt, provider, session_id) -> list[Sample]:
    """Sustained low-rate load for ~10min — memory / pool leak observation."""
    out = []
    for i in range(S5_TOTAL):
        s = await send_message(
            client, jwt, session_id,
            f"[S5 sustained #{i+1}/{S5_TOTAL}] one-line mood check.",
            scenario="S5", provider=provider,
        )
        out.append(s)
        if i < S5_TOTAL - 1:
            await asyncio.sleep(S5_INTERVAL_S)
    return out


async def scenario_s6(client, jwt, provider, session_id) -> list[Sample]:
    """Oversized prompt — expect provider 400, mapped to 502 category=invalid_request."""
    huge = "Please summarize this transcript: " + ("blah " * (S6_PROMPT_CHARS // 5))
    s = await send_message(
        client, jwt, session_id, huge,
        scenario="S6", provider=provider,
    )
    return [s]


SCENARIO_FUNCS = {
    "s1": scenario_s1,
    "s2": scenario_s2,
    "s3": scenario_s3,
    "s4": scenario_s4,
    "s5": scenario_s5,
    "s6": scenario_s6,
}

SCENARIO_COST = {
    "s1": 5,
    "s2": sum(S2_WAVES),
    "s3": S3_BURST,
    "s4": S4_DUP_COUNT,
    "s5": S5_TOTAL,
    "s6": 1,
}


# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------

def categorize_samples(samples: list[Sample]) -> dict[str, Any]:
    by_status: dict[str, int] = {}
    by_error: dict[str, int] = {}
    latencies_ok = []
    latencies_all = []
    for s in samples:
        latencies_all.append(s.latency_ms)
        key = str(s.http_status) if s.http_status is not None else "exception"
        by_status[key] = by_status.get(key, 0) + 1
        if s.error:
            ekey = s.error.split(":")[0]
            by_error[ekey] = by_error.get(ekey, 0) + 1
        if s.ok():
            latencies_ok.append(s.latency_ms)

    def pct(arr, p):
        if not arr:
            return None
        arr = sorted(arr)
        k = max(0, min(len(arr) - 1, int(round(p / 100 * (len(arr) - 1)))))
        return arr[k]

    return {
        "n": len(samples),
        "ok": len(latencies_ok),
        "by_status": by_status,
        "by_error": by_error,
        "lat_ok_p50": pct(latencies_ok, 50),
        "lat_ok_p95": pct(latencies_ok, 95),
        "lat_ok_p99": pct(latencies_ok, 99),
        "lat_all_p50": pct(latencies_all, 50),
        "lat_all_p95": pct(latencies_all, 95),
    }


def write_report(samples: list[Sample], started_at: datetime, plan: list[Plan]) -> Path:
    ts = started_at.strftime("%Y%m%dT%H%M%SZ")
    md = REPORT_DIR / f"smoke_{ts}.md"
    jsonp = REPORT_DIR / f"smoke_{ts}.json"

    # Group
    grouped: dict[tuple[str, str], list[Sample]] = {}
    for s in samples:
        # collapse S2-w5/w10/... back under S2 for summary
        scen = s.scenario.split("-")[0]
        grouped.setdefault((scen, s.provider), []).append(s)

    lines: list[str] = []
    lines.append(f"# Prod chat smoke test — {ts}")
    lines.append("")
    lines.append(f"- Base URL: `{BASE_URL}`")
    lines.append(f"- Account: `{EMAIL}`")
    lines.append(f"- Total requests sent: **{len(samples)}**")
    lines.append(f"- Hard cap: {HARD_REQUEST_CAP}")
    lines.append("")
    lines.append("## Plan")
    for p in plan:
        lines.append(f"- {p.scenario} / {p.provider}: {p.request_count} requests")
    lines.append("")
    lines.append("## Summary per scenario × provider")
    lines.append("")
    for (scen, prov), grp in sorted(grouped.items()):
        stats = categorize_samples(grp)
        lines.append(f"### {scen} — {prov}")
        lines.append(f"- requests: {stats['n']}")
        lines.append(f"- ok (2xx): {stats['ok']}")
        lines.append(f"- status distribution: {stats['by_status']}")
        if stats["by_error"]:
            lines.append(f"- exceptions: {stats['by_error']}")
        if stats["lat_ok_p50"] is not None:
            lines.append(
                f"- latency ok (ms): p50={stats['lat_ok_p50']:.0f} "
                f"p95={stats['lat_ok_p95']:.0f} p99={stats['lat_ok_p99']:.0f}"
            )
        # Show worst 3 non-2xx snippets for debugging
        bads = [s for s in grp if not s.ok()]
        if bads:
            lines.append(f"- non-2xx samples (showing up to 3):")
            for b in bads[:3]:
                lines.append(
                    f"  - status={b.http_status} lat={b.latency_ms:.0f}ms "
                    f"err={b.error} body=`{b.response_snippet[:200]}`"
                )
        lines.append("")

    lines.append("## Cross-scenario notes for follow-up")
    lines.append("")
    lines.append("Check the prod backend log for the following window and confirm:")
    started_iso = started_at.isoformat()
    finished_iso = datetime.now(timezone.utc).isoformat()
    lines.append(f"- Window: `{started_iso}` → `{finished_iso}`")
    lines.append("- Every non-2xx response should have a matching `[error]` log line.")
    lines.append("- Every 5xx should have produced a Discord alert with `LLM_PROVIDER_ERROR` code.")
    lines.append("- `[object Object]` should NOT appear in the log — if it does, prod is still on pre-PR#20 code.")
    lines.append("")
    lines.append("## Suggested grep")
    lines.append("```bash")
    lines.append("docker logs --since 30m mindecho_backend_prod 2>&1 | grep -E '\\[error\\]|object Object|LLM_PROVIDER_ERROR'")
    lines.append("```")

    md.write_text("\n".join(lines))
    jsonp.write_text(json.dumps([asdict(s) for s in samples], indent=2))
    return md


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def parse_args():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--scenarios", default="s1,s2,s3,s4,s5,s6",
                    help="comma-separated subset (default: all)")
    ap.add_argument("--provider", choices=["gemini", "anthropic", "both"], default="both")
    ap.add_argument("--dry-run", action="store_true",
                    help="print plan + budget then exit, no requests")
    ap.add_argument("--no-s5", action="store_true",
                    help="skip the 10-minute sustained scenario")
    return ap.parse_args()


def build_plan(scenarios: list[str], providers: list[str]) -> tuple[list[Plan], int]:
    plan: list[Plan] = []
    total = 0
    for s in scenarios:
        for p in providers:
            cost = SCENARIO_COST[s]
            plan.append(Plan(scenario=s.upper(), provider=p, request_count=cost))
            total += cost
    return plan, total


async def run():
    args = parse_args()

    # Validate env
    missing = [
        name for name, val in [
            ("INFERENCE_TEST_ACCOUNT_EMAIL", EMAIL),
            ("INFERENCE_TEST_ACCOUNT_PASSWORD", PASSWORD),
            ("GEMINI_TEST_SESSION_ID", GEMINI_SESSION),
            ("ANTHROPIC_TEST_SESSION_ID", ANTHROPIC_SESSION),
        ] if not val
    ]
    if missing:
        sys.exit(f"Missing env: {missing}")

    scenarios = [s.strip().lower() for s in args.scenarios.split(",") if s.strip()]
    for s in scenarios:
        if s not in SCENARIO_FUNCS:
            sys.exit(f"Unknown scenario: {s}")
    if args.no_s5 and "s5" in scenarios:
        scenarios.remove("s5")

    providers = ["gemini", "anthropic"] if args.provider == "both" else [args.provider]

    plan, total = build_plan(scenarios, providers)

    print(f"Plan ({total} requests, cap={HARD_REQUEST_CAP}):")
    for p in plan:
        print(f"  {p.scenario} / {p.provider}: {p.request_count}")

    if total > HARD_REQUEST_CAP:
        sys.exit(f"ABORT: planned {total} > cap {HARD_REQUEST_CAP}")

    if args.dry_run:
        print("\n[dry-run] exiting before any HTTP request.")
        return

    started_at = datetime.now(timezone.utc)
    started_mono = time.time()
    print(f"\nStart: {started_at.isoformat()}")

    limits = httpx.Limits(max_keepalive_connections=30, max_connections=60)
    async with httpx.AsyncClient(limits=limits) as client:
        jwt = await login(client)
        print(f"Login OK, token len={len(jwt)}")

        all_samples: list[Sample] = []
        for scen in scenarios:
            fn = SCENARIO_FUNCS[scen]
            for prov in providers:
                print(f"\n>>> {scen.upper()} / {prov}")
                session_id = PROVIDERS[prov]
                try:
                    results = await fn(client, jwt, prov, session_id)
                except Exception as e:
                    print(f"  scenario crashed: {e}")
                    continue
                ok_n = sum(1 for r in results if r.ok())
                print(f"  done: {len(results)} reqs, {ok_n} ok")
                all_samples.extend(results)
                if len(all_samples) >= HARD_REQUEST_CAP:
                    print(f"  reached cap, stopping early")
                    break
            if len(all_samples) >= HARD_REQUEST_CAP:
                break

    elapsed = time.time() - started_mono
    print(f"\nFinished in {elapsed:.0f}s, {len(all_samples)} total samples")

    report_path = write_report(all_samples, started_at, plan)
    print(f"Report: {report_path}")
    print(f"JSON:   {report_path.with_suffix('.json')}")

    print("\n=== Quick console summary ===")
    grouped: dict[tuple[str, str], list[Sample]] = {}
    for s in all_samples:
        scen = s.scenario.split("-")[0]
        grouped.setdefault((scen, s.provider), []).append(s)
    for (scen, prov), grp in sorted(grouped.items()):
        stats = categorize_samples(grp)
        print(f"{scen}/{prov}: n={stats['n']} ok={stats['ok']} status={stats['by_status']}")


if __name__ == "__main__":
    asyncio.run(run())
