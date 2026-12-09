# Field report 2026-12: grants that match what the user approved

Status: partly implemented on this branch (see "Done"). The rest is design for the owner to decide.

## Problem

Releasing a product (Emblem 0.1.2) took about 25 grant round-trips and prevented no mistakes: every block was on
something the owner had already approved. The owner's intent for Heli is narrow: carry tasks and skills across projects,
and guard git push, merge and tag against mistakes, consistently. The report listed eight problems. Each is checked here
against the code.

| # | Problem | Cause in the code | Outcome |
|---|---|---|---|
| 1 | A grant is used by a call that never ran or failed | `decidePreToolUse` spends the use at PreToolUse (hook-core "Final decision is allow: consume"); no PostToolUse hook is registered, so Heli never learns that the host refused the call or that it failed | Design (below) |
| 2a | `--minutes 120` printed `scope: once` | `lib/cli/grant.mjs` defaulted `--scope` to `once` and used `--minutes` only as an expiry | Fixed |
| 2b | `--scope session` needs a session id | `issueGrant` requires `subjectSessionId`; the CLI read only `--session` or `HELI_SESSION_ID` | Fixed |
| 3 | The resource follows the cwd | `grantRequest` and `resolvePushTargets` used `ctx.worktreeRoot`, which comes from the hook's cwd, not from `git -C`, `cd` or `gh -R` | Fixed |
| 4 | Read-only commands blocked | `gitTagReadOnly` did not know `--sort`/`--format`/`-i`; `heli grant issue --help` matched the privilege rule | Fixed |
| 5 | Text in a heredoc matched as a command | Not a false positive when the delimiter is unquoted: bash runs the backticks of Markdown code spans in the body. Quoted heredocs pass (fixed before 0.12.0). Interpreter heredocs (`python3 - <<'PY'`) are still read, on purpose | Hint added to the deny |
| 6 | Hooks enforce where Heli is not set up | With no workspace, the push gate still asked for a grant, and `heli grant issue` then failed with WORKSPACE_NOT_FOUND: nobody could lift it | Fixed (advisory) |
| 7 | Two guard layers ask twice | The host's permission layer runs after the Heli hook and does not know a Heli grant paid for the call | Design (below) |

## Done

- `--minutes N` without `--scope` issues a `time` grant. `--scope once --minutes N` is still one use with an expiry.
  `issue` and `list` print the uses left and the expiry.
- `--scope session` without `--session` picks the agent session that made a tool call most recently in the last 30
  minutes (nearest the resource first), the same window approved runs use, and prints which. With none, the error lists
  the active sessions.
- A remote git write is checked against the repository it writes: the folder after the command's `cd`s and `git -C`
  options, or the local clone whose remote a `gh`/`glab -R owner/name` names (the folder's own repository or one the
  workspace lists). A call that writes two repositories needs a grant for each. A folder Heli cannot read (`$DIR`,
  `~user`, a folder that does not exist) is checked where the hook runs, as before, and the deny says how to name it.
- `git tag` with only listing-shape options and no tag name is a listing. `heli grant issue --help` (and `-h`, also for
  `run approve`, `governance set`, `yolo on`) is help, exactly the command and one help flag.
- Outside every Heli workspace, approvals (`git.push`, `env.write`, the built-in force-push approval) are a notice, not a
  deny. SessionStart there says so in two lines instead of the legacy-workspace text.
- A hard deny on a command with an unquoted heredoc says that the shell would run its backticks, and how to write text.

## Risk changes

- **Pushes outside Heli workspaces are no longer gated** (they could only be lifted with YOLO or `HELI_ALLOW_GIT_PUSH`
  before). T6 hard denies (`rm -rf`, `git reset --hard`, `git clean -fdx`, ...) and Heli's self-protection (agent-run
  `heli grant issue`, writes to Heli state, hook-disabling settings) still apply everywhere. A push that lands in a Heli
  workspace from outside (`git -C <ws>/repo push`), or whose folder Heli cannot read, is still checked. To keep the old
  behaviour, the user sets `HELI_UNMANAGED=enforce` in the host's environment (the hook refuses agent edits that set
  `HELI_` variables in Claude settings).
- **The resource fix closes a gap**: before, a grant for the repository in the cwd paid for `git -C ../other push`.
- **`heli grant issue --help` passes the hook.** The CLI prints help before it dispatches (since 2026-10), and each of
  the five commands also refuses a caller without a terminal, so an older CLI that ran the command would still refuse the
  agent.
- **Session grants can be issued without an id.** A wrong pick narrows the grant to another agent session of the same
  workspace; it never widens it.

## Design: count a grant only when its command ran (problems 1 and 7)

Options:

1. **Reserve, then settle.** PreToolUse reserves the use, keyed by the host's tool-call id. A PostToolUse (or the host's
   failure event) settles it: spent on success, refunded on positive evidence that the command did not run or failed
   (non-zero exit, a failure event). A reservation nobody settles is spent after a timeout, never refunded, so a
   host that skips the post event can never get more uses than were granted. Needs: `PostToolUse` (and the failure event
   where the host has one) in every plugin's hooks, a reservation ledger next to `consumed.jsonl`, and tests per host.
   Risk: a push that partly succeeded (one ref pushed, another refused) and exited non-zero gets its use back.
2. **Refund only through the user:** `heli grant refund <id>`. Human-only, so safe, but it is another round-trip.
3. **Make once grants rare.** Plan grants (below) and time grants cover a release; once grants stay for one-offs.
4. **Tell the host Heli approved it.** When a Heli grant paid for the whole call, return `permissionDecision: "allow"`
   so the host does not ask again. This turns a Heli grant into a host approval for everything else in the command
   (`git push && curl ...`), so only for a command with a single segment, and only on hosts that document the field.

Recommendation: 3 now (plan grants), then 1 with refunds only on positive evidence. Do 4 only for single-segment
commands, and only if the owner accepts that Heli's grant replaces the host's prompt for that call.

## Design: plan grants (proposal 2)

Approved runs (`heli run approve`) already turn one approval into a push grant for one branch. Extend the `heli-run`
block with `merge: [12, 13]` and `push: [feat/a, feat/b]`, and a `git-merge` constraint that covers `gh pr merge <n>`
only for the listed numbers of the plan's repository, while the plan's sha256 is unchanged. Tags, releases, deploys and
`main` stay outside. Size: parsing the PR number and `-R`, one constraint kind, the run display, tests. Recommended for
the next release.

## Design: workspace opt-in (proposal 7)

Done: no workspace means advisory approvals. Left to decide:

- `HELI_UNMANAGED=silent`: also drop the notice and the SessionStart text outside workspaces.
- Enabling the plugin per project in the host (`enabledPlugins` in a project's `.claude/settings.json`) instead of
  globally. This removes the T6 floor too, which the owner said never caused friction.

Recommendation: keep the floor and advisory approvals; add `silent` only if the notices turn out to be noise.

## Design: skills at the moment they apply (proposal 8)

Today SessionStart injects a skill-usage bootstrap once. Option: a small trigger map shipped with the skills
(`gh pr merge` → `branch` merge checklist, `git tag` / `gh release create` → `release`), delivered as additional
context on the matching tool call, through the host's channel for that (check each host's hook docs; a deny reason is
the wrong channel). Recommendation: a trigger map of at most ten entries, one line each, pointing at a skill name, not
pasting the skill.

## Design: case baseline capture (proposal 9)

A case baseline is notes for the next project, not authority. Options for where it lives: the machine's Heli data
directory (`<data>/baselines/`), shared across projects, or the project's `.heli/` (committed, shared with the team).
Proposed: `heli baseline add <file> [--project <name>]`, `heli baseline list`, and SessionStart listing the titles of
the latest three (one line each). Agents may write baselines (they are not protected state). A `case-baseline` skill
with the template from the Emblem baseline is offered at `heli run done`. Recommendation: the machine store, since the
owner's goal is carrying lessons across projects.

## Rollback

Revert the branch's commits. No stored format changed: grants issued with `--minutes` alone are ordinary `time` grants.
