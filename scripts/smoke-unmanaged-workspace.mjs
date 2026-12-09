#!/usr/bin/env node
/**
 * Outside every Heli workspace (no .heli/ binding and no .heli-harness/ in the folder or above), Heli's approvals are
 * advisory (field report 2026-12).
 *
 * The plugin's hooks run in every folder the host opens. Outside a Heli workspace there is no grant store, so a push was
 * denied with a `heli grant issue` that itself failed (WORKSPACE_NOT_FOUND): a block nobody could lift but YOLO. Now:
 * - git.push, env.write and the built-in approvals (`git push --force`) pass there with a notice, unless HELI_UNMANAGED=enforce;
 * - T6 hard denies and Heli's self-protection apply everywhere, as before;
 * - a push from outside INTO a Heli workspace (`git -C <ws>/repo push`), or to a place Heli cannot read (`git -C "$D"`), is
 *   still checked, against the workspace's grants;
 * - SessionStart outside a workspace says so in two lines instead of the legacy-workspace guidance.
 * Also: a hard deny of an unquoted here-document says that the shell runs its backticks and how to write text instead.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGrant } from "../lib/cli/grant.mjs";
import { linkProject } from "../lib/cli/link.mjs";
import { setupHeli } from "../lib/cli/setup.mjs";
import { buildSessionContext, evaluatePreToolUse } from "../.heli-harness/adapters/shared/hook-core.mjs";
import { scrubHeliProcessEnv } from "./lib/hermetic-env.mjs";

scrubHeliProcessEnv();
const startedIn = process.cwd();
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "heli-unmanaged-")));
const plain = join(scratch, "plain");
const project = join(scratch, "project");
const app = join(project, "repos", "app");
const env = { ...process.env, HELI_CONFIG_DIR: join(scratch, "config"), HELI_DATA_DIR: join(scratch, "data"), HOME: join(scratch, "home") };
process.env.HELI_CONFIG_DIR = env.HELI_CONFIG_DIR;
process.env.HELI_DATA_DIR = env.HELI_DATA_DIR;
process.on("exit", () => {
	process.chdir(startedIn);
	rmSync(scratch, { recursive: true, force: true });
});
for (const dir of [plain, join(plain, "sub"), app, env.HOME]) mkdirSync(dir, { recursive: true });
for (const dir of [plain, app]) assert.equal(spawnSync("git", ["init", "-q", dir], { encoding: "utf8" }).status, 0);
setupHeli({ env });
linkProject(startedIn, project, { env });

const call = (cwd, command, extraEnv = {}) => evaluatePreToolUse({ cwd, host: "test", env: { ...env, ...extraEnv }, toolName: "Bash", toolInput: { command } });
const write = (cwd, path) => evaluatePreToolUse({ cwd, host: "test", env, toolName: "Write", toolInput: { file_path: path, content: "A=1\n" } });

// Advisory outside a workspace: allowed, with a notice that names what was not gated.
for (const command of ["git push origin main", "git push --force origin main", "gh pr merge 3 --squash", "cd sub; git push"]) {
	const result = call(plain, command);
	assert.equal(result.deny, false, `${command}: ${result.reason}`);
	assert.ok(result.advisory?.includes("git.push"), command);
	assert.match(result.notice, /no Heli workspace here/);
}
const env1 = write(plain, join(plain, ".env"));
assert.equal(env1.deny, false, env1.reason);
assert.deepEqual(env1.advisory, ["env.write"]);

// The floor stays everywhere.
for (const command of ["rm -rf build", "git reset --hard", "heli grant issue --action git.push"]) {
	const result = call(plain, command);
	assert.equal(result.deny, true, command);
	assert.equal(result.code, "TIER_BLOCKED", command);
}

// HELI_UNMANAGED=enforce keeps the old behavior.
assert.equal(call(plain, "git push origin main", { HELI_UNMANAGED: "enforce" }).code, "REMOTE_PUSH_DENIED");

// A push that lands in a Heli workspace is checked there, from wherever it is run, and its grant works.
// Single quotes: a Windows path has backslashes, which a POSIX shell (and the hook's parser) would read as escapes.
const into = call(plain, `git -C '${app}' push origin main`);
assert.equal(into.code, "REMOTE_PUSH_DENIED");
assert.match(into.reason, /--resource /);
const old = process.cwd();
process.chdir(app);
const quiet = console.log;
console.log = () => {};
try {
	runGrant(["issue", "--action", "git.push", "--scope", "time", "--minutes", "5"], { terminal: { stdin: true, stdout: true } });
} finally {
	console.log = quiet;
	process.chdir(old);
}
assert.equal(call(plain, `git -C '${app}' push origin main`).deny, false, "the workspace's grant pays for it");
assert.equal(call(plain, `cd '${app}' && git push origin main`).deny, false);
// A place Heli cannot read is not advisory: it might be a workspace.
assert.equal(call(plain, 'git -C "$TARGET" push origin main').code, "REMOTE_PUSH_DENIED");
// A .env inside a workspace written from outside is not advisory either.
assert.equal(write(plain, join(app, ".env")).code, "ENV_WRITE_DENIED");

// Inside a workspace nothing changed: no grant for this push, no pass.
assert.equal(call(project, "git push origin main").code, "REMOTE_PUSH_DENIED");

// SessionStart outside a workspace: short, and says what applies.
const context = buildSessionContext(plain, { host: "test", env });
assert.match(context, /no Heli workspace here/);
assert.doesNotMatch(context, /Workspace mode: legacy/);
assert.match(context, /Heli skill usage:/, "skills stay available");
assert.match(buildSessionContext(plain, { host: "test", env: { ...env, HELI_UNMANAGED: "enforce" } }), /HELI_UNMANAGED=enforce/);

// An unquoted here-document runs its backticks: the hard deny says so and how to write text instead.
const unquoted = call(project, "cat > notes.md <<EOF\nAsk the owner to run `heli grant issue --action git.push`\nEOF");
assert.equal(unquoted.code, "TIER_BLOCKED");
assert.match(unquoted.reason, /Quote the delimiter/);
assert.equal(call(project, "cat > notes.md <<'EOF'\nAsk the owner to run `heli grant issue --action git.push`\nEOF").deny, false, "quoted: text");
assert.doesNotMatch(call(project, "rm -rf build").reason, /Quote the delimiter/);

console.log("unmanaged workspace smoke ok");
