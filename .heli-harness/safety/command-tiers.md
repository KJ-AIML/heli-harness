# Command Tiers

**Current release:** `v0.12.0`

`command-rules.json` is a runtime guard policy source where compatible host hooks expose sufficient structured input. The current classifier normalizes common command forms, destructive variants, shell redirection writes, sensitive paths, and obvious secret-like write content before matching rules. This is not a sandbox and does not replace host permissions or executor containment.

Risk tiers summarize workflow impact; they are not authority levels. Actual permission depends on trusted policy, scoped grant when needed, current resource authority, and enforcement/evidence coverage.

**What the hooks enforce:** T6 rules (hard deny) and T5 rules (approval), plus the built-in push gate and `.env` gate. T0–T4 below are guidance for agents and reviewers, not runtime checks: a T3 or T4 entry in `command-rules.json` (and its `defaultTierGuidance`) is not enforced. Give a rule tier T5 if it must wait for approval.

## Built-in hard-deny floor

The kernel ships non-removable rules that apply even when this workspace's `command-rules.json` is empty. A project rule that reuses a built-in id is ignored, so a built-in can be neither removed nor weakened. Every rule is evaluated: any T6 match is a hard deny that scoped grants, YOLO and `HELI_ALLOW_COMMAND` cannot override, and each matched T5 rule needs its own approval.

- `destructive-delete` (T6): `rm` with recursive + force in any spelling (`-rf`, `-fr`, `-r -f`, `-Rf`, `--recursive --force`).
- `git-clean-force` (T6): `git clean` with `-f` plus `-d` and/or `-x` (dry runs excepted).
- `git-reset-hard` (T6): `git reset --hard`.
- `windows-rmdir` / `windows-del` (T6): `rd`/`rmdir` or `del`/`erase` with `/s`.
- `powershell-remove-item-recurse-force` (T6): `Remove-Item` (or an alias) with `-Recurse` and `-Force`, abbreviations included.
- `find-delete` (T6): `find ... -delete` without a name/path filter.
- `heli-privileged-command` / `heli-host-integration-removal` (T6): agent-run approvals, YOLO, takeovers, write transfers or removal of Heli; a human runs these in their own terminal.
- `git-push-force` (T5): `git push --force`, `-f`, `--force-with-lease` or a `+refspec`, on top of the `git.push` approval.

The push gate is built in too: every remote git write needs the `git.push` approval (a scoped grant, `HELI_ALLOW_GIT_PUSH` or YOLO) — `git push`, `git subtree push`, and `gh pr merge` / `glab mr merge`, which land a pull request on its base branch.

The shipped `command-rules.json` also asks for approval (T5, removable by a project) for `gh release create`, `docker push`, `kubectl apply` / `kubectl delete` (not with `--dry-run=client|server`) and `terraform apply` / `terraform destroy`. `heli update` adds newly shipped rules to an existing project's file without touching its own.

Commands are normalized before matching: quotes and escapes are removed, `git` global options (`-C`, `-c`, `--git-dir`, ...) are skipped, chains (`;`, `&&`, `||`, `|`, newlines) and subshells are split into segments, and `sh -c`, `bash -c`, `cmd /c`, `pwsh`/`powershell -Command` (and `-EncodedCommand`) payloads are evaluated too. Text run by a tool named for bash is matched the way bash reads it, and the body of a here-document that the command only reads as data (`git commit -F - <<'EOF'`, `cat > notes.md <<'EOF'`, `gh pr create --body-file -`) is text, not commands; a body that anything in the command could run (a shell, `eval`, `source`, a loop, a pipe into a shell, `$(...)` in an unquoted body) is still read as commands. A missing or unreadable `command-rules.json` in a Heli workspace denies shell commands until it is restored (`heli update` recreates it in an embedded workspace).

Read-only forms of the shipped T5 release rules are not release actions and need no approval: `git tag` alone or with a list/verify option (`-l`, `--list`, `-n`, `--contains`, `--points-at`, `--merged`, `-v`) or, with no tag name, only listing-shape options (`--sort`, `--format`, `--column`, `--color`, `-i`/`--ignore-case`), a bare `npm version` (or `--json`), `npm publish --dry-run` / `pnpm publish --dry-run`, and `heli sync auto` / `heli sync e2e` without `on`/`off`. For any rules-file T5 rule, its words followed by `--help` alone are help, and so is `heli grant issue --help` / `-h` (also `run approve`, `governance set`, `yolo on`): exactly the command and one help flag; every other Heli privilege command stays a hard deny with or without `--help`. A read-only flag next to a writing one (`git tag -l -d v1`) still needs approval.

Outside every Heli workspace (no `.heli/` binding or `.heli-harness/` in the folder or above) there is no grant store, so approvals there (remote git writes, `.env` writes, the built-in `git push --force` approval) are advisory: the call runs and the hook prints a notice. T6 hard denies and Heli's self-protection apply everywhere. A remote write that lands in a Heli workspace (`git -C <workspace>/repo push`), or whose folder Heli cannot read (`git -C "$DIR"`), is still checked against that workspace's grants. `HELI_UNMANAGED=enforce` in the host's environment keeps every approval enforced outside workspaces too.

A push's grant is the grant of the repository it writes: the folder after the command's `cd`s and `git -C` options, or for `gh`/`glab -R owner/name` the local clone with that remote, not the folder the agent's shell happens to be in.

## T0 - Read-only inspection

- Examples: `rg`, `git status`, `cat`, `ls`
- Default guidance: usually allow

## T1 - Non-mutating validation

- Examples: `node --check`, `bash -n`, focused read-only lint
- Default guidance: usually allow

## T2 - Local mutation

- Examples: editing tracked files, local code generation inside the resolved resource scope
- Default guidance: allow only when target/resource authority and policy permit

## T3 - Dependency, build, or runtime actions

- Examples: dependency installation, local builds, runtime services, broad test commands
- Default guidance: evaluate side effects/cost and policy obligations

## T4 - Network, API, or cost-bearing actions

- Examples: billable API calls, remote downloads, hosted test runs
- Default guidance: follow the applicable policy evidence; not enforced at runtime (use a T5 rule for anything that must wait for approval)

## T5 - Git, release, or deploy actions

- Examples: `git push`, `git tag`, `npm publish`, release creation
- Default guidance: explicit scoped approval plus target/resource validation

## T6 - Destructive, secret-bearing, or outside-root actions

- Examples: destructive reset/delete, secret exfiltration, forbidden outside-root mutation
- Default guidance: hard deny by default
- Normal temporary grants do not make T6 rules grantable.
