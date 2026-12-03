# Multi-Agent Agile Concurrent TDD Governance Specification (caslatch)

> Chinese original: [WORKFLOW.md](WORKFLOW.md)

This specification defines a lightweight engineering loop with explicit heterogeneous default role separation: **Reconnaissance & Implementation default to `dsh` (`deepseek-flash`), while Testing & Auditing default to `codex` (`gpt-6.2-sol`, `reasoningEffort: "xhigh"`)**. The projection direction is fixed: **slice spec doc → tests → implementation**.

## 0. Core Principles and Default Role Split

1. **Explicit heterogeneous role split (red/blue separation by default)**:
   - **Reconnaissance & Implementation**: `dsh` (`dsh --profile headless`, default author model `deepseek-flash`).
   - **Testing & Auditing**: `codex` (`gpt-6.2-sol`, `reasoningEffort: "xhigh"`; overridable per project in `agents/caslatch.json`).
2. **Optimistic locking first**: front-load the effort into writing precise tickets (frozen signatures + non-overlapping whitelists + acceptance points); concurrent execution is then reliable by default. At merge points `caslatch check` performs deterministic CAS validation; only when bounds are crossed or the gate is red do we roll back and re-dispatch.
3. **The coordinator saves tokens but never reviews zero diffs (`1+1+n` spot-check + volume guardrail)**: `dsh` reads broad swaths of code, implements business logic, and analyzes long logs; `codex` writes strong independent tests and performs isolated read-only audits; the coordinator only reads a one-line gate verdict, a three-line agent report, and a compact structured audit verdict — and at merge time reviews **`1+1+n` diffs**: one changed file randomly selected by `caslatch check`, one high-risk seam file chosen by the coordinator, plus the `n` `MUST_INSPECT` files. `n` is merged from explicit `--must-inspect`, `.dsh/must-inspect.json`, and the read-only `lib/diff-hints.mjs` probe (navigation only, never blocking); `n>3` emits `TOO_MANY_MUST_INSPECT` (hotspot overload), while real non-locked diff volume exceeding `sliceBudget` (defaults `maxFiles=12`, `maxLines=600`) emits `SLICE_TOO_LARGE` (`1+1+n` sampling is insufficient; split the slice or widen manual review).
4. **Minimal infrastructure**: no worktrees, no intermediate lock commits, no heavyweight statistics framework. Static governance documents and thin wrappers live in the project's `agents/`; dynamic locks and logs live in the gitignored `.dsh/`.

## 1. Dispatch, Isolation, and Contract Boundaries

- **Default role matrix**: Recon = `dsh` (read-only), Tests = `codex` (spec → tests), Implementation = `dsh` (spec + tests → impl), Audit = `codex` (read-only heterogeneous audit).
- **Optimistic concurrency within one workspace**: split work by module into **non-overlapping write whitelists** and write directly into the main workspace — dependencies are shared for free, with zero merge cost.
- **Shared write points are excluded from whitelists**: generated tables, lock files, spec documents, accepted tests, and `.dsh/` must not enter a worker agent's whitelist; the coordinator handles them after the merge.
- **Contracts first, details deferred**: cross-module public interfaces (types, signatures, events, error codes) are pinned down by the coordinator before dispatching concurrent agents; intra-module implementation details are left to be discovered during the test and implementation stages.
- **Minimal ticket template** (inline in the dispatch message; no new document): `Goal` (one sentence) / `Frozen signatures` (cross-module interfaces) / `Write whitelist` (non-overlapping `file:line` or directories) / `Acceptance` (executable assertions and commands) / `Non-goals` (explicitly out of scope).
- **Agent closing-report contract (three lines + optional NOTE)**:
  ```text
  STATUS: DONE | BLOCKED | FAILED
  FILES: <changed paths, comma-separated; 无 when none>
  CHECK: <command + one-line result>
  NOTE: <one-line risk/blocker/decision needed; optional>
  ```
  The coordinator must not merge unless `STATUS` is `DONE` and `CHECK` is PASS.

## 2. Three-Tier Routing & Precedence (Strict Lane by Default)

Matched **top-to-bottom** with no overlap:

| Priority | Tier | Scope | Flow |
|---|---|---|---|
| 1 (highest) | **Coordinator Direct Edit** | a few lines in a single file, typo/comment fix, or 1–2 local lookups with no contract or behavior change | coordinator edits directly and runs targeted checks without spawning external agents |
| 2 (explicit exception) | **Fast Lane** | beyond direct edit, but limited to docs-only, mechanical bulk replacement, or isolated scaffolding with zero concurrency/auth/state-machine/persistence risk; reason must be recorded in the ticket | short spec and frozen signatures inline in the ticket → `codex` writes tests (RED, or a single worker handles trivial RED→GREEN) → `dsh` implements (GREEN) → `caslatch check` + `caslatch gate`; **on the 1st rework, the coordinator escalates to Strict Lane and runs one `codex` heterogeneous audit** (strictly before the 2-retry circuit breaker) |
| 3 (default) | **Strict Lane** | all remaining features, bug fixes, and refactors (mandatory for concurrency races, security/auth, core state machines, persistence atomicity) | full §3 loop: `dsh` recon → spec lock → `codex` test lock → `dsh` impl → `codex` audit → refresh shared artifacts → final `caslatch gate` |

> Strict is the default. `caslatch` itself is stateless and does not persist rework counts; the coordinator enforces escalation and `caslatch audit` on the 1st rework. Never default to Fast Lane merely to move faster.

## 3. Strict Lane Loop (6 Steps)

1. **Parallel reconnaissance (on demand, default `dsh`)**: dispatch read-only `dsh` workers concurrently; they report only `file:line` plus a one-line impact statement, never pasted code.
2. **Slice spec, interface stubs, and spec lock (Gate 0)**:
   - the coordinator writes the single slice spec for this round (numbered items `S1/S2…` or Gherkin, one per line) plus the frozen cross-module signatures, and finalizes them with the user;
   - when new public interfaces are involved, write signature-only interface stubs first and pass the type check, so that tests compile and genuinely fail (RED) on their assertions;
   - run `caslatch lock spec <spec-path>` to write `.dsh/lock.json` (no intermediate commits; the first whitelist contains only test files, which inherently locks down the interface stubs and business code).
3. **First batch (`codex`): spec → tests**:
   - by default dispatch `codex` (`gpt-6.2-sol`, `xhigh`) along file boundaries to write repro/contract tests and guard control tests; **modifying the spec document, the interface stubs, or any business code is strictly forbidden**;
   - test comments must describe permanent contracts only (**no transient "expected RED / stub" comments**), and test files must end with a single trailing LF newline.
4. **Test acceptance and test lock (Gate 1)**:
   - actually run the suite to confirm the new-behavior tests genuinely fail (RED) and the guard tests genuinely pass (GREEN), and that `caslatch check --allow <test whitelist>` passes;
   - **pre-lock assertion review**: for core state machines, formal verifiers, or whenever an external heterogeneous auditor is unavailable, the coordinator reviews test assertions and invariant lists before locking tests to catch tautological checks, overly permissive transition graphs, and non-idempotent constraints early;
   - run `caslatch lock test <test-path…>` to lock the test baseline hashes.
5. **Second, independent batch (`dsh`): spec + tests → implementation**:
   - by default dispatch `dsh` (`deepseek-flash`) to implement the business code concurrently, within the whitelist and the frozen contracts, updating the affected long-lived docs in the same pass;
   - if the spec, signatures, or tests turn out to be wrong, the agent **must stop and report back**; unilateral changes are forbidden.
6. **Merge validation, `1+1+n` spot-check, `codex` heterogeneous audit, shared artifact refresh, and final gate (Gate 2)**:
   - run `caslatch check --allow <implementation whitelist> [--must-inspect <files...>] [--no-diff-hints]`: validate the spec lock, confirm the test lock is unchanged, and check for out-of-bounds writes; on `PASS` it prints one randomly selected file (`RANDOM_SPOT_CHECK`), merged `MUST_INSPECT(n)`, and any hotspot/volume advisories;
   - **coordinator `1+1+n` diff spot-check & volume advisory**: review "the `RANDOM_SPOT_CHECK` file + one self-chosen high-risk file + every `MUST_INSPECT` file"; `n` is deduplicated across the explicit argument, `.dsh/must-inspect.json` (`string[]` or `{ "files": [...] }`), and the read-only probe (normally `n=0`; `n>3` emits `TOO_MANY_MUST_INSPECT`). When non-locked diff volume exceeds `sliceBudget` (defaults `maxFiles=12`, `maxLines=600`), `SLICE_TOO_LARGE(files=..., lines=...)` advises splitting the slice or widening review; neither advisory blocks;
   - **read-only diff probe (`lib/diff-hints.mjs`)**: scans only `+` lines from `git diff HEAD --unified=0` and untracked text files for `ESCAPE` / `EMPTY_CATCH` / `SPIKE` / `FORMAT_NOISE` / `DEEP_NESTING` / `BOOL_ARGS`, excluding internal paths, binary data, oversized files, and default non-code suffixes. `DIFF_HINTS` is navigation only: every item must be verified against source, is never a finding, and never blocks;
   - **insert one heterogeneous audit unconditionally** (`caslatch audit --stage gate2 [--contract <file>] …`, default `codex` `gpt-6.2-sol` `xhigh`): under the §4 contract, review test quality (too loose / over-mocked / off-spec) and implementation (concurrency, security, state machines, persistence, cross-module seams) in one isolated read-only session;
   - **refresh shared write points before the final gate**: once the audit passes, the coordinator refreshes generated tables, lockfiles, and other shared outputs **first**, and **then** runs `caslatch gate` for the full gate (complete logs go to `.dsh/logs/`; the coordinator reads only the one-line verdict) so the exact snapshot committed is the one that passed the gate.

## 4. Heterogeneous Agent Audit Mechanism (First-Class Operation)

- **A first-class operation that does not advance state**: it can be inserted at any pause point, runs in an isolated short read-only session, and only produces a verdict — it modifies no files, touches no locks, and advances no stage.
- **Three hard independence invariants**:
  1. **Mutual exclusion by `model id`**: `auditor_model_id !== author_model_id` (default `dsh` `deepseek-flash` implementation audited by `codex` `gpt-6.2-sol` `xhigh`; also configurable in `agents/caslatch.json` to `cursor-agent`, etc.); otherwise the tool fails closed and refuses to run.
  2. **Auditors are mutually invisible**: parallel audits are isolated from one another and share neither intermediate nor final output.
  3. **Read-only plus snapshot comparison**: before and after the audit, `caslatch` automatically compares a whole-repo snapshot fingerprint (including `.dsh/lock.json`); any write side effect immediately yields `SNAPSHOT: DIRTY` and `AUDIT: BLOCK`.
- **Three audit-output iron laws**:
  1. Every `DIFF_HINTS` item must be verified against the original source; reporting a hint directly as a finding invalidates the audit.
  2. Judge only lines touched by this diff; pre-existing background issues belong in `OBSERVATIONS`, never in `FINDINGS`.
  3. No `HIGH` finding without a concrete trigger: an executable input/call path, or **(for concurrency, persistence, or state-machine defects in static audit) an explicit interleaving sequence or crash-point trace referencing exact lines in the diff**; pure speculation without a trigger sequence must be downgraded or moved to `OBSERVATIONS`.
- **Four behavioral review categories** (default focus): defensive fallback / broad catch that masks a real failure; zero-semantics forwarding wrappers; reinventing an existing repo capability; out-of-scope changes or formatting noise. Also inspect concurrency races, security/auth boundaries, core state machines, and persistence atomicity seams.
- **Mandatory Reduction Pass**: emit a non-empty `REDUCE: <removable layer/compat branch/redundant abstraction, or 无>`. Missing it fails closed as `AUDIT: BLOCK` + `AUDIT_INCOMPLETE`, even when the auditor wrote `AUDIT: PASS`.
- **Optional architecture contract**: set via `--contract <file>` or `agents/caslatch.json`'s `auditor.contract`; otherwise auto-detect `ARCH_CONTRACT.md` at the repo root. `--contract ""` or `false` disables it. The audit contract stays inline in this document and `lib/audit.mjs`.
- **Trigger rules (enforced by the coordinator; tool is stateless)**:
  - Strict Lane: **always once at Gate 2**; at Gate 0/1, inserted manually on demand;
  - Fast Lane: **on the 1st rework**, the coordinator escalates to Strict Lane and runs one heterogeneous audit (before the 2-retry circuit breaker); after any coordinator circuit-breaker takeover, run a final audit and `caslatch gate`.
- **The coordinator decides when no heterogeneous auditor is available**:
  - `caslatch audit` is itself a one-shot action (run once, verify the snapshot, write the report, return a verdict); if the auditor is not configured, fails to spawn, or exits non-zero without a structured verdict, the tool only returns `AUDIT: UNAVAILABLE`.
  - upon `AUDIT: UNAVAILABLE`, the **coordinator** decides according to the original plan: review the diff directly, dispatch a read-only `dsh` (paired with `caslatch snap` to verify read-only), or switch to another heterogeneous auditor.
- **Output format (token-efficient)**:
  ```text
  AUDIT: PASS | BLOCK | UNAVAILABLE
  MODEL: <auditor_model_id> (author: <author_model_id>)
  SNAPSHOT: CLEAN | DIRTY
  FINDINGS: <无, or [HIGH|MED|LOW] file:line — one-sentence issue, joined by " ; ">
  REDUCE: <removable layer/compat branch, or 无; MISSING (AUDIT_INCOMPLETE) when absent>
  OBSERVATIONS: <only emitted when non-empty>
  REPORT: .dsh/logs/<filename>
  ```

## 5. Reverse Loop, Stop-Loss, and Delivery

- **The only reverse channel**: when downstream work or an audit finds a spec gap or a public-interface error, that can only be reported back; the coordinator then changes the spec → `caslatch lock spec` → `codex` syncs the tests and `caslatch lock test` → `dsh` updates the implementation.
- **Test fast loop**: typo or fixture-path fixes that do not weaken assertion strength may be applied directly to the tests with coordinator approval, refreshing `caslatch lock test`.
- **Out-of-bounds changes / lock tampering**: revert the out-of-bounds changes, then re-dispatch to a brand-new role-appropriate agent (`codex` for tests, `dsh` for implementation) with a tighter whitelist.
- **Gate red**: hand the failing log path under `.dsh/logs/` to a new `dsh` agent for targeted repair; leftover few-line fixes are completed by the coordinator.
- **Circuit-breaker caps**: the same sub-ticket may be re-dispatched at most **2 times**, and the same slice may take at most **2 reverse loops**; beyond that the coordinator takes over and runs a final heterogeneous audit (for non-trivial edits) and `caslatch gate` before finishing.
- **Delivery red lines**: worker agents (`dsh` / `codex`) are forbidden from `commit` / `push` / `reset` / `checkout` / `stash` / `clean`, tagging, or deploying; when the user says "commit", that means a local `git commit` only — never push or release without explicit authorization.
