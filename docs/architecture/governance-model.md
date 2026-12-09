# Heli-Harness Governance Model — v0.12.1

**Status:** Current canonical governance model
**Current release:** `v0.12.1`
**Architecture index:** [README.md](README.md)
**Convergence contract:** [Heli v1 Architecture Convergence RFC](../superpowers/specs/2026-09-18-heli-v1-architecture-convergence.md)

## Summary

Heli is a portable governance and coordination layer for coding agents. It owns policy resolution, normalized governance decisions, scoped approvals, modeled resource authority, capability-evidence interpretation, optional durable work/evidence records, decision receipts, and deterministic explanation of its own decisions.

Heli deliberately does not own the host's model loop, conversation transcript, task scheduler, sandbox implementation, long-running process supervisor, or general memory.

## Core rule

> Facts describe. Trusted policy constrains. Resource authority scopes. Grants approve. Evidence explains. Adapters translate.

A permitted action is bounded by:

```text
trusted policy ceiling
  ∩ applicable scoped grant
  ∩ current resource authority
  ∩ required enforcement/evidence coverage
```

Project-controlled files may narrow the trusted ceiling. They cannot elevate it.

## Topology

```text
Host agent / IDE
      |
      v
Host adapter / hook
      |
      v
Canonical evaluator + transition layer
  |        |         |         |
policy   grants   authority  receipts
      |
      +--> project binding (.heli/)
      +--> trusted user/global config (~/.heli/)
      +--> execution-local operational state
```

### Shared/global distribution

Global Heli means distribution and trusted user configuration.

It may contain:

- installed package/runtime;
- user policy/preferences;
- machine identity;
- trusted grant store;
- rebuildable workspace locator;
- execution-local data roots.

It must not become one global mutable active-project/task/lease singleton.

### Project binding

A linked project contains a small committed `.heli/` surface:

- `workspace.json` — logical project/workspace identity and resource declarations;
- `heli.lock` — behavior-relevant runtime/protocol/schema pins;
- optional project `profiles/`, `policies/`, `safety/`, and `skills/`.

Committed project binding must not contain live grants, sessions, authority leases, capability observations, credentials, process handles, or other machine-local authorization.

Paths identify resources; they are not trust anchors.

### Execution-local operational state

Live coordination is bound to the machine/execution namespace.

Cloning or moving a repository does not copy authorization. A clone may preserve logical workspace identity while receiving a fresh machine/execution identity.

## Resource-scoped authority

Since v0.11, the authority boundary is the modeled **resource**, not a task name.

For a conflicting local worktree resource, Heli conservatively models one active writer authority unless an executor provides stronger isolation/fencing semantics.

Authority transitions include conflict-checked acquire/reacquire, renew, transfer, revoke, release, and inspect behavior with generation/revision tracking.

A stale owner cannot regain authority merely by renewing an expired record after another actor acquired the resource.

A cooperative Heli lease is not a claim that arbitrary already-running processes are physically fenced. Stronger containment must come from the executor/host and be reported as such.

## Work records

A task is an optional durable work record/provenance object.

Use one when:

- work spans sessions;
- handoff matters;
- multiple actors coordinate;
- verification obligations are significant;
- investigation/diagnosis must persist;
- evidence/reporting is required.

Ordinary reversible work does not need a named task merely to be authorized.

The CLI may retain task vocabulary for compatibility, but task identity is not the root authority boundary.

## Policy composition

Policy sources have different trust roles:

- built-in Heli safety ceiling;
- trusted user/global policy;
- project policy;
- explicit bounded grants.

Project policy may narrow the trusted ceiling. A repository cannot grant itself more power by editing its own policy or manifest.

Hard-deny classes remain hard denies unless an explicitly different trusted policy contract says otherwise. Normal temporary grants do not bypass T6 hard-deny rules, and the kernel's built-in T6 floor cannot be removed by project rules.

Grants and YOLO are issued by a human at an interactive terminal. The governed agent cannot issue its own: the hooks hard-deny agent-run `heli grant issue` / `heli yolo on` / `heli run approve` / `heli governance set`, and the Heli state that encodes authority is not agent-writable.

The governed agent cannot change the rules it runs under either. In a linked project the hooks refuse agent writes to `.heli/safety/**` (command rules), `.heli/policies/**`, `.heli/workspace.json` and `.heli/heli.lock`, and moving or removing `.heli` itself (`HELI_POLICY_PROTECTED`, under YOLO too); reading them is fine, and `.heli/profiles` and `.heli/skills` stay agent-writable. A human edits these files, or the Heli CLI rewrites them (`heli link`, `heli update`).

## Scoped grants

A grant carries governance-relevant scope:

- grant ID;
- issuer (`local-user`: the human at the terminal that ran `heli grant issue`);
- action selector (`git.push`, `env.write`, `command.approval.<rule-id>`; a trailing `*` matches a family);
- resource selector (a worktree, or `workspace` for every resource of the workspace);
- optional execution scope (`--execution` pins one checkout; by default any checkout of the workspace on this machine);
- optional host-session binding (`--scope session`; with no `--session` or `HELI_SESSION_ID`, the active agent session most recently seen in the last 30 minutes, nearest the resource's folder first);
- created/expiry time (`--minutes N`; `--minutes` without `--scope` issues a `time` grant; `--scope time` defaults to 60 minutes; `--scope once --minutes N` is one use that expires after N minutes);
- end condition: one use (`--scope once`) or reusable until expiry or revocation;
- optional constraint on what the call does beyond its action (today `git-push`, from an approved run: which remote and branches, unforced, and the sha256 of the plan it was approved with);
- revocation state.

The trusted-policy ceiling (`grantableActions`) limits which actions can be granted at all, and is checked again whenever a grant is used. Delegation (a grant that issues grants) and N-use counts are not implemented.

Typical UX:

- allow once;
- allow for this host session;
- allow this workspace/resource;
- allow for N minutes.

Time by itself is not sufficient scope.

### Approved runs (unreleased)

An approved run approves a plan instead of one action. The plan names what it needs in a `heli-run` block (`branch`, `push`, `remote`, `hours`, `keep-going`). `heli run approve <plan>` is human-only like `heli grant issue`: an interactive terminal, and the hooks refuse an agent-run one. It shows what the run allows and what stays blocked, records the run in Heli's data directory, and with `push: yes` issues a time-scoped `git.push` grant with a `git-push` constraint.

That grant covers a remote git write only when every push it makes lands, unforced, on the plan's branch of the plan's remote, and only while the plan file is byte-for-byte the text that was approved. `main`, `master`, the usual default branches and the remote's own default are refused at approval. Tags, `--all`, deletions, other refs, subtree pushes and `gh pr merge` are never covered. Every other gate is unchanged.

The run binds to the agent session most recently active near the plan around or since the time it was written (`--session` names one). On Claude Code a Stop hook keeps that session working until it reports `heli run done`, or `heli run blocked "<what it needs>"`, at most 40 times per run, and fails open. `done` and `stop` revoke the run's grant; expiry ends everything. Design: [Approved runs](../design/approved-runs.md).

## Canonical evaluator and transitions

Human CLI, machine-readable surfaces, hooks, and explain must not invent separate authority semantics.

Conceptually they share:

1. context resolution;
2. policy resolution;
3. evaluation;
4. authority transition;
5. decision/evidence recording;
6. current explanation;
7. historical-decision explanation.

Machine protocol is a transport over those semantics, not a second governance engine.

## Decision receipts and explain

A governance receipt records or references:

- decision ID;
- evaluator/protocol/schema identity;
- normalized action/resources;
- execution/host identity;
- policy/profile provenance;
- matched/rejected rules;
- grant IDs;
- authority resource/generation/revision;
- relevant capability evidence;
- evaluation time;
- decision/reason codes/obligations;
- approval/execution/verifier correlations.

Historical explanation is fixed to historical inputs. Later policy changes do not rewrite why an older decision occurred.

## Capability evidence

Capability evidence is surface-specific. Distinguish at least:

1. declared;
2. loaded;
3. observed;
4. tested enforcement;
5. execution containment.

An installed plugin file does not prove that the host loaded it. An observed callback does not prove every equivalent write/effect surface is enforced.

Evidence should bind to host/version, adapter/runtime identity, host session/execution namespace, configuration hash, observation time, and invalidation/freshness information where relevant.

## S0–S3

S0–S3 are workflow/risk summaries, not authorization levels.

- **S0** — read/query.
- **S1** — ordinary reversible local change.
- **S2** — additional evidence/coordination.
- **S3** — high-impact/sensitive action.

Authorization still derives from concrete action/resource/policy/grant/coverage facts.

## Evidence and trace

Heli keeps a governance trace, not a universal event-sourced copy of the agent runtime.

High-value records include:

- authority transitions;
- grant issuance/revocation/consumption;
- governance decisions;
- capability observations;
- required verifier results;
- work-record transitions.

Host transcripts and executor logs remain owned by those systems and may be correlated by ID.

Portable evidence may move. **Authorization does not move with evidence.**

## Adapters

Adapters translate actual host semantics.

An adapter should truthfully declare/test the surfaces it can observe or enforce, such as:

- session start;
- pre-tool interception;
- post-tool/result visibility;
- approval request integration;
- subagent lifecycle identity;
- structured tool input;
- sandbox/executor evidence;
- worktree isolation;
- completion/stop lifecycle.

Unknown or unsupported surfaces stay unknown/unsupported.

Current host claims live in the [Adapter Support Matrix](../ADAPTER_SUPPORT_MATRIX.md).

## Embedded compatibility

The historical `.heli-harness/` workspace layout remains supported for compatibility and hermetic/offline use.

It includes embedded task/session/lease/index/target concepts from earlier releases. Those compatibility records must not override the current linked-project rules when a project has `.heli/workspace.json`.

First linked cutover fails closed while active embedded writer authority exists.

## Historical documents

Older v0.5–v0.9 architecture/design records are preserved for provenance. They are not current authority.

Use the [architecture index](README.md) to distinguish current from historical/experimental documents.
