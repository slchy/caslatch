# Multi-Agent Agile Concurrent TDD Governance Specification (caslatch)

> Chinese original: [WORKFLOW.md](WORKFLOW.md)

This specification defines a lightweight engineering loop in which a coordinator agent orchestrates concurrent worker agents (e.g. `dsh`) and one heterogeneous read-only auditor agent (e.g. Cursor CLI `grok-4.7-xhigh-fast` or Codex `gpt-6.2-sol`). The projection direction is fixed: **slice spec doc → tests → implementation**.

## 0. Core Principles

1. **Optimistic locking first**: front-load the effort into writing precise tickets (frozen signatures + non-overlapping whitelists + acceptance points); concurrent execution is then reliable by default. At merge points `caslatch check` performs deterministic CAS validation; only when bounds are crossed or the gate is red do we roll back and re-dispatch.
2. **The coordinator saves tokens but never reviews zero diffs (1+1 spot-check)**: worker agents read broad swaths of code, write tests, write implementations, and run long logs; the heterogeneous auditor reads the full diff in its own isolated short session and persists a report to disk; the coordinator only reads a one-line gate verdict, a three-line agent report, and a five-line structured audit verdict — and at merge time always reviews **2 diffs**: one changed file randomly selected by `caslatch check`, plus the one high-risk seam file the coordinator considers most worth reviewing.
3. **Minimal infrastructure**: no worktrees, no intermediate lock commits, no heavyweight statistics framework. Static governance documents and thin wrappers live in the project's `agents/`; dynamic locks and logs live in the gitignored `.dsh/`.

## 1. Dispatch, Isolation, and Contract Boundaries

- **Optimistic concurrency within one workspace**: split work by module into **non-overlapping write whitelists** and write directly into the main workspace — dependencies are shared for free, with zero merge cost.
- **Shared write points are excluded from whitelists**: generated tables, lock files, spec documents, accepted tests, and `.dsh/` must not enter a worker agent's whitelist; the coordinator handles them after the merge.
- **Contracts first, details deferred**: cross-module public interfaces (types, signatures, events, error codes) are pinned down by the coordinator before dispatching concurrent agents; intra-module implementation details are left to be discovered during the test and implementation stages.
- **Small-change exception**: one or two local lookups, or a fix of a few lines, are done directly by the coordinator.

## 2. Risk-Based Routing (Fast Lane by Default)

| Lane | Scope | Flow |
|---|---|---|
| **Fast Lane** (default) | routine slices that do not involve the four categories below | short spec and frozen signatures inline in the ticket → a single agent completes "tests (self-reported RED) → implementation (GREEN)" in one pass → `caslatch check` + `caslatch gate`; after **2** rework rounds on the same slice, one heterogeneous audit is inserted automatically |
| **Strict Lane** | concurrency races, security/authentication, core state machines, persistence atomicity (or similar slices that were reworked recently) | runs the full "spec → tests → implementation" loop in §3, with one heterogeneous audit always inserted at Gate 2 |

## 3. Strict Lane Loop (6 Steps)

1. **Parallel reconnaissance (on demand)**: dispatch read-only worker agents concurrently; they report only `file:line` plus a one-line impact statement, never pasted code.
2. **Slice spec, interface stubs, and spec lock (Gate 0)**:
   - the coordinator writes the single slice spec for this round (numbered items `S1/S2…` or Gherkin, one per line) plus the frozen cross-module signatures, and finalizes them with the user;
   - when new public interfaces are involved, write signature-only interface stubs first and pass the type check, so that tests compile and genuinely fail (RED) on their assertions;
   - run `caslatch lock spec <spec-path>` to write `.dsh/lock.json` (no intermediate commits; the first whitelist contains only test files, which inherently locks down the interface stubs and business code).
3. **First agent batch: spec → tests**:
   - along file boundaries, concurrently write repro/contract tests and guard control tests; **modifying the spec document, the interface stubs, or any business code is strictly forbidden**;
   - test comments must describe permanent contracts only (**no transient "expected RED / stub" comments**), and test files must end with a single trailing LF newline.
4. **Test acceptance and test lock (Gate 1)**:
   - actually run the suite to confirm the new-behavior tests genuinely fail (RED) and the guard tests genuinely pass (GREEN), and that `caslatch check --allow <test whitelist>` passes;
   - **pre-lock assertion review**: for core state machines, formal verifiers, or whenever an external heterogeneous auditor is unavailable, the coordinator reviews test assertions and invariant lists before locking tests to catch tautological checks, overly permissive transition graphs, and non-idempotent constraints early;
   - run `caslatch lock test <test-path…>` to lock the test baseline hashes.
5. **Second, independent agent batch: spec + tests → implementation**:
   - dispatch a *different* agent to implement the business code concurrently, within the whitelist and the frozen contracts, updating the affected long-lived docs in the same pass;
   - if the spec, signatures, or tests turn out to be wrong, the agent **must stop and report back**; unilateral changes are forbidden.
6. **Merge validation, 1+1 spot-check, heterogeneous audit, and full gate (Gate 2)**:
   - run `caslatch check --allow <implementation whitelist>`: validate the spec lock, confirm the test lock is unchanged, and check for out-of-bounds writes; on `PASS` it automatically prints one randomly selected file to review (`RANDOM_SPOT_CHECK`);
   - **coordinator 1+1 diff spot-check**: the coordinator always reviews the diffs of "the file named by `RANDOM_SPOT_CHECK` plus the one high-risk file it considers most worth reviewing" — this guards against attention blind spots while keeping tokens in check;
   - **insert one heterogeneous audit unconditionally** (`caslatch audit --stage gate2 …`): in an isolated read-only session, review test quality (too loose / over-mocked / off-spec) and implementation (concurrency, security, state machines, persistence, and cross-module seams) together;
   - run `caslatch gate` for the full gate (complete logs go to `.dsh/logs/`; the coordinator reads only the one-line verdict), after which the coordinator refreshes generated tables and lock files in one pass.

## 4. Heterogeneous Agent Audit Mechanism (First-Class Operation)

- **A first-class operation that does not advance state**: it can be inserted at any pause point, runs in an isolated short read-only session, and only produces a verdict — it modifies no files, touches no locks, and advances no stage.
- **Three hard independence invariants**:
  1. **Mutual exclusion by `model id`**: `auditor_model_id !== author_model_id` (e.g. a `dsh` DeepSeek implementation audited by `cursor-agent` `grok-4.7-xhigh-fast` or `codex` `gpt-6.2-sol`, configurable in `agents/caslatch.json` via `auditor.tool` / `model` / `reasoningEffort` / `timeoutMs`); otherwise the tool fails closed and refuses to run.
  2. **Auditors are mutually invisible**: parallel audits are isolated from one another and share neither intermediate nor final output.
  3. **Read-only plus snapshot comparison**: before and after the audit, `caslatch` automatically compares a whole-repo snapshot fingerprint (including `.dsh/lock.json`); any write side effect immediately yields `SNAPSHOT: DIRTY` and `AUDIT: BLOCK`.
- **Trigger rules (Option C)**:
  - Strict Lane: **always once at Gate 2**; at Gate 0/1, inserted manually on demand;
  - Fast Lane: automatically once after **2** rework rounds on the same slice.
- **The coordinator decides when no heterogeneous auditor is available**:
  - `caslatch audit` is itself a one-shot action (run once, verify the snapshot, write the report, return a verdict); if the auditor is not configured, fails to spawn, or exits non-zero without a structured verdict, the tool only returns `AUDIT: UNAVAILABLE`.
  - upon `AUDIT: UNAVAILABLE`, the **coordinator** decides according to the original plan: review the diff directly, dispatch a read-only `dsh` (paired with `caslatch snap` to verify read-only), or switch to another heterogeneous auditor.
- **Output format (token-efficient)**:
  ```text
  AUDIT: PASS | BLOCK | UNAVAILABLE
  MODEL: <auditor_model_id> (author: <author_model_id>)
  SNAPSHOT: CLEAN | DIRTY
  ISSUES: <none, or one line per issue: [High|Med] file:line one-sentence problem>
  REPORT: .dsh/logs/<filename>
  ```

## 5. Reverse Loop, Stop-Loss, and Delivery

- **The only reverse channel**: when downstream work or an audit finds a spec gap or a public-interface error, that can only be reported back; the coordinator then changes the spec → `caslatch lock spec` → syncs the tests and `caslatch lock test` → updates the implementation.
- **Test fast loop**: typo or fixture-path fixes that do not weaken assertion strength may be applied directly to the tests with coordinator approval, refreshing `caslatch lock test`.
- **Out-of-bounds changes / lock tampering**: revert the out-of-bounds changes, then re-dispatch to a brand-new agent with a tighter whitelist.
- **Gate red**: hand the failing log path under `.dsh/logs/` to a new agent for targeted repair; leftover few-line fixes are completed by the coordinator.
- **Circuit-breaker caps**: the same sub-ticket may be re-dispatched at most **2 times**, and the same slice may take at most **2 reverse loops**; beyond that the coordinator takes over.
- **Delivery red lines**: worker agents are forbidden from `commit` / `push` / `reset` / `checkout` / `stash` / `clean`, tagging, or deploying; when the user says "commit", that means a local `git commit` only — never push or release without explicit authorization.
