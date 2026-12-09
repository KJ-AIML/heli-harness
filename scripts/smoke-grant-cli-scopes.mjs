#!/usr/bin/env node
/**
 * `heli grant issue` gives the grant the user asked for (field report 2026-12).
 *
 * - `--minutes 120` alone printed `scope: once` and paid for one push: it now issues a `time` grant that lasts 120 minutes.
 *   `--scope once --minutes N` is still one use that expires after N minutes. The output and `heli grant list` show the
 *   uses left and the expiry.
 * - `--scope session` failed with GRANT_SESSION_REQUIRED unless the user found the agent's Heli session id: with no
 *   `--session` (or HELI_SESSION_ID) it now picks the agent session most recently active near the resource in the last
 *   30 minutes, says which, and still fails, listing the sessions, when there is none.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGrant } from "../lib/cli/grant.mjs";
import { linkProject } from "../lib/cli/link.mjs";
import { setupHeli } from "../lib/cli/setup.mjs";
import { readSession, writeSession } from "../lib/concurrency/session.mjs";
import { buildSessionContext, evaluatePreToolUse } from "../.heli-harness/adapters/shared/hook-core.mjs";
import { scrubHeliProcessEnv } from "./lib/hermetic-env.mjs";

scrubHeliProcessEnv();
const startedIn = process.cwd();
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "heli-grant-scopes-")));
const project = join(scratch, "project");
const env = { ...process.env, HELI_CONFIG_DIR: join(scratch, "config"), HELI_DATA_DIR: join(scratch, "data") };
process.env.HELI_CONFIG_DIR = env.HELI_CONFIG_DIR;
process.env.HELI_DATA_DIR = env.HELI_DATA_DIR;
process.on("exit", () => {
	process.chdir(startedIn);
	rmSync(scratch, { recursive: true, force: true });
});
mkdirSync(project, { recursive: true });
setupHeli({ env });
linkProject(startedIn, project, { env });
process.chdir(project);

const terminal = { stdin: true, stdout: true };
const captured = (fn) => {
	const lines = [];
	const log = console.log;
	console.log = (...args) => lines.push(args.join(" "));
	try {
		return { value: fn(), text: lines.join("\n") };
	} finally {
		console.log = log;
	}
};
const issue = (...args) => captured(() => runGrant(["issue", "--action", "git.push", ...args], { terminal }));
const payload = (id, n) => ({ session_id: id, tool_use_id: `call-${n}`, tool_name: "Bash", tool_input: { command: "git push origin feat/x" } });
let calls = 0;
const push = (hostSession = "claude-a") => evaluatePreToolUse({ cwd: project, host: "claude-code", env, toolName: "Bash", toolInput: { command: "git push origin feat/x" }, hookPayload: payload(hostSession, ++calls) });

// --minutes alone: a time grant, good for every push until it expires.
{
	const { value, text } = issue("--minutes", "120");
	assert.equal(value.grant.scope, "time");
	assert.equal(value.grant.remainingUses, null);
	const minutesLeft = (Date.parse(value.grant.expiresAt) - Date.now()) / 60000;
	assert.ok(minutesLeft > 119 && minutesLeft <= 120, `expires in ${minutesLeft} minutes`);
	assert.match(text, /scope: time/);
	assert.match(text, /uses: unlimited until expiry/);
	assert.match(text, /expires: \d{4}-/);
	assert.equal(push().deny, false);
	assert.equal(push().deny, false, "a time grant is not used up");
	assert.match(captured(() => runGrant(["list"])).text, /scope=time uses=unlimited until expiry/);
	captured(() => runGrant(["revoke", value.grant.grantId]));
}
// --scope once --minutes N: still one use, now with an expiry the output shows.
{
	const { value, text } = issue("--scope", "once", "--minutes", "10");
	assert.equal(value.grant.scope, "once");
	assert.ok(value.grant.expiresAt);
	assert.match(text, /uses: 1 left/);
	assert.equal(push().deny, false);
	assert.equal(push().code, "REMOTE_PUSH_DENIED", "one use");
}
assert.throws(() => issue("--minutes", "soon"), (error) => error.code === "INVALID_GRANT_MINUTES");

// --scope session with no session anywhere: the error says what to do.
assert.throws(() => issue("--scope", "session"), (error) => error.code === "GRANT_SESSION_REQUIRED" && /--scope time/.test(error.message));

// Two agent sessions; the one that made the latest tool call is picked, and the grant is good for it alone.
buildSessionContext(project, { host: "claude-code", hookPayload: { session_id: "claude-a" }, env, recordSessionStart: true });
buildSessionContext(project, { host: "claude-code", hookPayload: { session_id: "claude-b" }, env, recordSessionStart: true });
const sessionOf = (hostSession) => push(hostSession).ctx.sessionId;
const sessionA = sessionOf("claude-a");
const sessionB = sessionOf("claude-b");
assert.ok(sessionA && sessionB && sessionA !== sessionB);
// Make B older than A: A is the one the user is working with.
const older = readSession(project, sessionB);
writeSession(project, { ...older, lastSeenAt: new Date(Date.now() - 5 * 60000).toISOString() });
{
	const { value, text } = issue("--scope", "session");
	assert.equal(value.grant.subjectSessionId, sessionA);
	assert.match(text, new RegExp(`session: ${sessionA} \\(picked`));
	assert.equal(push("claude-a").deny, false);
	assert.equal(push("claude-a").deny, false, "a session grant lasts for the session");
	assert.equal(push("claude-b").code, "REMOTE_PUSH_DENIED", "another session gets nothing from it");
}
// --session still names one explicitly.
assert.equal(issue("--scope", "session", "--session", sessionB).value.grant.subjectSessionId, sessionB);
// Sessions not seen for over 30 minutes are not picked.
for (const id of [sessionA, sessionB]) writeSession(project, { ...readSession(project, id), lastSeenAt: new Date(Date.now() - 31 * 60000).toISOString() });
assert.throws(() => issue("--scope", "session"), (error) => error.code === "GRANT_SESSION_REQUIRED" && error.message.includes(sessionA));

console.log("grant cli scopes smoke ok");
