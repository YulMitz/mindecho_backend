# Prompt Cache OpenSpec Workflow Plan

> **Status:** Converted to OpenSpec workflow and ready for Kanban execution.  
> **OpenSpec change:** `openspec/changes/add-anthropic-prompt-caching/`  
> **Source analysis:** this file's previous implementation plan for Anthropic prompt caching.  
> **Project constraints:** follow `AGENTS.md`; do not run dev/prod compose; do not commit, push, open PRs, rebase, merge, deploy, or run live provider-key tests without explicit approval.

## Goal

Implement Anthropic prompt caching for Step 2 therapy generation in a safe, metric-first way:

- default off behind `ANTHROPIC_PROMPT_CACHE_ENABLED`;
- Anthropic-only for this change;
- no prompt padding to force the 4,096-token floor;
- preserve Gemini/default behavior;
- expose cache read/write token metrics in inference usage and stored message metadata.

## OpenSpec Artifacts

The plan has been split into a spec-driven OpenSpec change:

- Proposal: `openspec/changes/add-anthropic-prompt-caching/proposal.md`
  - Purpose: why this change exists, scope, non-goals, impact.
- Design: `openspec/changes/add-anthropic-prompt-caching/design.md`
  - Purpose: cache boundary, feature flag, eligibility, metrics, risks.
- Tasks: `openspec/changes/add-anthropic-prompt-caching/tasks.md`
  - Purpose: implementation checklist for coder/reviewer workflow.
- Spec delta: `openspec/changes/add-anthropic-prompt-caching/specs/anthropic-prompt-caching/spec.md`
  - Purpose: acceptance requirements and scenarios.

## Workflow

1. **Planner/OpenSpec validation**
   - Validate artifacts with `openspec validate add-anthropic-prompt-caching --strict`.
   - Fix proposal/design/tasks/spec formatting before coding.

2. **Coder implementation**
   - Read all OpenSpec artifacts and `AGENTS.md`.
   - Implement tasks in `openspec/changes/add-anthropic-prompt-caching/tasks.md`.
   - Mark task checkboxes complete only after corresponding code/tests pass.
   - Keep changes focused and avoid overwriting unrelated dirty-tree work.

3. **Reviewer verification**
   - Review implementation against the OpenSpec spec delta and design decisions.
   - Run focused tests/syntax checks where feasible.
   - Block only for real issues needing coder changes or human decision.

4. **Orchestrator final verification**
   - Confirm reviewer has no blocking findings.
   - Confirm OpenSpec strict validation passes.
   - Summarize changed files, tests, risks, and no commit/push/PR.

## Kanban Task Graph

- `planner`: validate/refine OpenSpec artifacts for `add-anthropic-prompt-caching`.
- `coder`: implement the validated OpenSpec change; depends on planner.
- `reviewer`: review implementation; depends on coder.
- `orchestrator`: final verification and user-facing handoff; depends on reviewer.

## Decisions Already Made

- Do not ask for a branch/PR decision; Mulkooo handles push/PR.
- Do not increase `TOKEN_CAP` in this change.
- Do not run live Anthropic/Gemini API-key tests.
- Do not pad prompts.
- Default-off feature flag is required.

## Deferred Decisions

These are explicitly outside this implementation and should not block coding:

- Whether to raise `TOKEN_CAP` after metrics show actual cache eligibility/hit rate.
- Whether Anthropic 1-hour prompt-cache TTL is worth higher write cost.
- Whether to add Gemini context caching in a separate OpenSpec change.
