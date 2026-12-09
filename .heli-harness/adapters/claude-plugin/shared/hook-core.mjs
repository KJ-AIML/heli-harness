/**
 * Shared Heli-Harness guard logic for adapter hooks/plugins.
 * Host wrappers handle stdin/stdout protocol differences; this module stays pure.
 *
 * v0.5.24: concurrent session foundation via ./concurrency/*
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
	resolveExecutionContext,
	evaluateOwnershipGate,
	evaluateForeignWorktreeWrite,
	buildConcurrentSessionContext,
	readTaskGateForContext,
	readPlanGateForContext,
	isTaskStateWriteForContext,
} from "./concurrency/resolve.mjs";
import { observeRuntimeCapability } from "./concurrency/attestation.mjs";
import { resolveYolo, allowGitPushScoped, allowEnvWriteScoped } from "./concurrency/yolo-scope.mjs";
import { sessionHoldsWriteLease, refreshLease } from "./concurrency/lease.mjs";
import { findWorkspaceRoot, isDirectory, resolveWorktreeRoot } from "./concurrency/paths.mjs";
import { listWorkspaceRepos } from "./concurrency/workspace-repos.mjs";
import { consumeApplicableGrant, findUsableGrants } from "./concurrency/grant.mjs";
import { hashText } from "./concurrency/ids.mjs";
import { resourceIdForWorktree } from "./concurrency/resource-authority.mjs";
import { isLinkedWorkspace } from "./concurrency/project-binding.mjs";
import { readGovernanceProfile } from "./concurrency/flow-governance.mjs";
import { recordContinuationIntent } from "./concurrency/continuation.mjs";
import { evaluateDiagnosisWriteGate, readActionPolicy, readDiagnosis } from "./concurrency/diagnosis.mjs";
import {
	analyzeCommand,
	approvalReason,
	commandWritesFiles,
	evaluateCommandRules,
	hardDenyReason,
	remoteGitWriteLocations,
	shellWriteTargets,
} from "./command-policy.mjs";
import { COMMAND_ANALYSIS_LIMITS, argvCommandText } from "./command-policy.mjs";
import { MCP_INPUT_LIMITS, mcpToolWrites, readMcpInput } from "./mcp-input.mjs";
import { stripComments } from "./shell-comments.mjs";
import {
	classifyShellWriteTargets,
	classifyToolPaths,
	disablesClaudeHooks,
	heliEnvironmentKeys,
	normalizePolicyPath,
	protectedEnvironmentReason,
	protectedPolicyReason,
	protectedWriteReason,
	settingsContentOf,
} from "./concurrency/protected-paths.mjs";

export { commandRuleTokens, commandMatchesRuleTokens } from "./command-policy.mjs";

export function field(text, label) {
	const match = new RegExp(`^${label}:[ \\t]*(.*)$`, "m").exec(text);
	return match ? match[1].trim() : "";
}

export function lastDecisionSections(text, max = 5) {
	if (!text) return "";
	const sections = text.split(/(?=^## )/m).filter((part) => part.startsWith("## "));
	return sections.slice(-max).join("").trim();
}

export function stepCountPlanWarning(text) {
	const stepCount = parseInt(field(text, "Step count") || "0", 10) || 0;
	const planField = field(text, "Plan").toLowerCase();
	if (stepCount >= 3 && (planField === "" || planField === "n/a")) {
		return `Warning: current-task.md declares Step count: ${stepCount} but Plan: is n/a — per HARNESS.md, a task with 3+ steps should have a plan.md. Consider creating one from .heli-harness/templates/plan.md, especially before a cross-CLI handoff.`;
	}
	return "";
}

export function planRollup(text) {
	if (!text) return "";
	const sections = text.split(/(?=^## )/m).filter((part) => part.startsWith("## "));
	if (!sections.length) return "";
	const titleMatch = /^# Plan: (.+)$/m.exec(text);
	const title = titleMatch ? titleMatch[1].trim() : "Untitled plan";
	const total = sections.length;
	const completeCount = sections.filter((section) => field(section, "Status").toLowerCase() === "complete").length;
	const current = sections.find((section) => field(section, "Status").toLowerCase() !== "complete");
	const lines = [`Active plan: ${title}`, `Progress: ${completeCount}/${total} steps complete`];
	if (current) {
		const stepTitleMatch = /^## (.+)$/m.exec(current);
		const stepTitle = stepTitleMatch ? stepTitleMatch[1].trim() : "current step";
		const status = field(current, "Status") || "(empty)";
		const attempts = field(current, "Attempts") || "0";
		lines.push(`Current step: ${stepTitle} — status: ${status} — attempts: ${attempts}`);
	} else {
		lines.push("All steps complete.");
	}
	return lines.join("\n");
}

/**
 * Compact skill-usage bootstrap for SessionStart.
 * Distinct from task/session/lease governance context. Injected once per context build.
 * Does not dump the skill library; points at host inventory + using-heli-skills.
 */
export function buildSkillUsageBootstrap() {
	return [
		"Heli skill usage:",
		"Heli skills are mandatory workflow resources when they match the task — not optional docs.",
		"Before substantive action, check for a relevant Heli skill (host skill inventory when the plugin is loaded, or .heli-harness/skills/<name>/SKILL.md).",
		"Load only matching skills; read each one's current body once per session (again only if it changed or the context was compacted); do not invent skills; do not load every skill.",
		"Process/workflow skills outrank implementation detail. Explicitly requested skills must be loaded.",
		"User instructions and Heli safety/ownership rules remain authoritative. Skill use does not change task, session, worktree, or lease identity.",
		"Subagents on a tightly scoped task should not restart the full controller skill stack.",
		"Protocol skill: using-heli-skills.",
	].join("\n");
}

export function appendSkillUsageBootstrap(contextText) {
	const text = contextText || "";
	if (text.includes("Heli skill usage:")) return text;
	const bootstrap = buildSkillUsageBootstrap();
	if (!text.trim()) return bootstrap;
	return `${text}\n\n${bootstrap}`;
}

export function buildSessionContext(cwd, { host = "unknown", hookPayload = null, env = process.env, recordSessionStart = false, sessionStartSource = "SessionStart" } = {}) {
	const ctx = resolveExecutionContext({
		cwd,
		environment: env,
		hookPayload,
		host,
		createIfMissing: true,
		refreshLeaseOnResolve: true,
	});
	if (recordSessionStart && ctx.workspaceRoot && ctx.sessionId) {
		try {
			observeRuntimeCapability(ctx.workspaceRoot, ctx.sessionId, {
				host,
				capability: "session_start",
				source: sessionStartSource,
			});
		} catch {
			// Evidence must not block the host from receiving session context.
		}
	}

	if (ctx.concurrentMode) {
		return appendSkillUsageBootstrap(buildConcurrentSessionContext(ctx, { env }));
	}

	if (!ctx.workspaceRoot) {
		// Not a Heli workspace (no .heli/ binding or .heli-harness/ upward): no task state to resume and no grant store, so
		// only the hard safety floor applies and approvals are advisory (see decidePreToolUse). Skills stay available.
		const enforce = String(env.HELI_UNMANAGED || "").trim().toLowerCase() === "enforce";
		return appendSkillUsageBootstrap([
			"Heli-Harness plugin context: no Heli workspace here (no .heli/ or .heli-harness/ in this folder or above).",
			enforce
				? "HELI_UNMANAGED=enforce: hard denies (rm -rf, git reset --hard, ...) apply, and pushes and other approvals still need a Heli grant, which needs a Heli workspace (`heli link`)."
				: "Only Heli's hard denies (rm -rf, git reset --hard, ...) and its self-protection apply; pushes and other approvals are not gated here. The user can run `heli link` to govern this folder.",
		].join("\n"));
	}

	const lines = [
		"Heli-Harness plugin context:",
		"Read .heli-harness/HARNESS.md before substantive work.",
		"Identify the active target repo from .heli-harness/workspace/target.json when present.",
		"Instruction files are not a sandbox; plugin hooks are guardrails only.",
		"",
		"Governance enforcement: plugin hooks active for this session (not a sandbox). Without this SessionStart marker in another host, treat governance as advisory/file-only.",
		"",
		"Workspace mode: legacy",
		"Legacy uses shared .heli-harness/state/current-task.md — multi-agent edits race (last writer wins).",
		"For parallel agents: heli task migrate-legacy --id <id> (or heli task create), then claim write + HELI_SESSION_ID. See skill concurrent-upgrade.",
	];

	const root = ctx.workspaceRoot || cwd;
	if (!existsSync(join(root, ".heli-harness", "HARNESS.md"))) {
		return appendSkillUsageBootstrap(lines.join("\n"));
	}

	const taskPath = join(root, ".heli-harness", "state", "current-task.md");
	if (existsSync(taskPath)) {
		const taskText = readFileSync(taskPath, "utf8").trim();
		if (taskText) {
			const status = field(taskText, "Current status").toLowerCase();
			const incomplete =
				status && status !== "complete" && status !== "idle" && !status.includes("none");
			lines.push(
				"",
				"Carried-over task state from .heli-harness/state/current-task.md:",
				taskText,
				"",
				"Acknowledge this before your first edit this session: confirm with the user whether to resume, abandon, or reset it. If it shows a target-repo mismatch against workspace/target.json, or 2+ failed attempts on an incomplete task, the PreToolUse hook will block Edit/Write/apply_patch calls until you update current-task.md (or run `heli target set <repo>`) to resolve it.",
			);
			if (incomplete) {
				lines.push(
					"",
					"MULTI-AGENT WARNING (legacy): this incomplete shared current-task.md is a single global ledger. A second agent editing it will swap/race. Prefer concurrent mode for parallel work.",
				);
			}
			const stepWarning = stepCountPlanWarning(taskText);
			if (stepWarning) lines.push("", stepWarning);
		}
	}

	const decisionsPath = join(root, ".heli-harness", "state", "decisions.md");
	if (existsSync(decisionsPath)) {
		const recentDecisions = lastDecisionSections(readFileSync(decisionsPath, "utf8"));
		if (recentDecisions) {
			lines.push("", "Recent durable decisions from .heli-harness/state/decisions.md:", recentDecisions);
		}
	}

	const planPath = join(root, ".heli-harness", "state", "plan.md");
	if (existsSync(planPath)) {
		const rollup = planRollup(readFileSync(planPath, "utf8"));
		if (rollup) {
			lines.push("", "Read the full plan file before resuming: .heli-harness/state/plan.md", rollup);
		}
	}

	return appendSkillUsageBootstrap(lines.join("\n"));
}

export function pathsFrom(value, out = []) {
	if (!value || typeof value !== "object") return out;
	for (const [key, item] of Object.entries(value)) {
		if (/path|file/i.test(key) && typeof item === "string") out.push(item);
		else if (item && typeof item === "object") pathsFrom(item, out);
	}
	return out;
}

export function patchPathsFrom(commandText, out = []) {
	const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
	let match;
	while ((match = re.exec(commandText))) out.push(match[1].trim());
	const moveRe = /^\*\*\* Move to: (.+)$/gm;
	while ((match = moveRe.exec(commandText))) out.push(match[1].trim());
	return out;
}

/**
 * Host adapters may use different names for file tools, but planning tools
 * such as `todo_write` are not repository mutations. Keep the known writer
 * list explicit, then use a path-aware fallback for equivalent names.
 */
export const DEFAULT_FILE_WRITE_TOOL_NAMES = Object.freeze([
	"Edit",
	"Write",
	// Claude Code's other file writers: one name each, so the verb-based fallback below never sees them as `edit`.
	"MultiEdit",
	"NotebookEdit",
	"apply_patch",
	"write",
	"edit",
	"WriteFile",
	"StrReplaceFile",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
	"multi_edit",
	"file_write",
	"file_edit",
	"fs.write",
	"filesystem.write",
	"search_replace",
]);

const FILE_MUTATION_VERB_SEQUENCES = Object.freeze([
	Object.freeze(["write"]),
	Object.freeze(["edit"]),
	Object.freeze(["replace"]),
	Object.freeze(["strreplace"]),
	Object.freeze(["str", "replace"]),
	Object.freeze(["apply", "patch"]),
	Object.freeze(["multi", "replace"]),
]);

function normalizedToolNameTokens(toolName) {
	return String(toolName ?? "")
		.toLowerCase()
		.split(/[_\-.]+/)
		.filter(Boolean);
}

function hasMutationVerb(tokens) {
	return FILE_MUTATION_VERB_SEQUENCES.some((sequence) =>
		tokens.some((_, start) => sequence.every((token, offset) => tokens[start + offset] === token)),
	);
}

/**
 * True when `toolName` is on the write-tool list (DEFAULT_FILE_WRITE_TOOL_NAMES unless
 * the caller passes its own), compared by name only and ignoring case. Unlike
 * isFileMutationTool it has no path-aware fallback, so a tool that merely looks like a
 * file writer is not one.
 */
export function isFileWriteToolName(toolName, writeToolNames = DEFAULT_FILE_WRITE_TOOL_NAMES) {
	const name = String(toolName ?? "").toLowerCase();
	for (const knownName of writeToolNames ?? DEFAULT_FILE_WRITE_TOOL_NAMES) {
		if (String(knownName).toLowerCase() === name) return true;
	}
	return false;
}

export function isFileMutationTool(
	toolName,
	{ paths = [], writeToolNames = DEFAULT_FILE_WRITE_TOOL_NAMES } = {},
) {
	const name = String(toolName ?? "");
	if (isFileWriteToolName(name, writeToolNames)) return true;
	if (!Array.isArray(paths) || paths.length === 0) return false;
	return hasMutationVerb(normalizedToolNameTokens(name));
}

// Claude Code on Windows runs commands through `PowerShell` (no Bash tool without
// Git Bash) and `Monitor` runs a background command; both carry `command` (a Monitor
// watching a WebSocket has a `ws` source instead).
const SHELL_TOOL_NAME_RE = /(^|[_\-.])(bash|shell|terminal|exec|run_command|run-command|powershell|pwsh|monitor)($|[_\-.])/;
// The PowerShell cmdlets and the PowerShell/cmd aliases that write. Cmdlets and aliases alike count only where a command goes
// (`Get-Help Remove-Item` names one and runs none), and aliases are also common words (`echo sc`).
const WRITE_COMMANDS = new Set([
	"set-content", "add-content", "out-file", "new-item", "remove-item", "move-item", "copy-item", "rename-item", "clear-content", "tee-object",
	"sc", "ac", "ni", "ri", "mi", "cpi", "rni", "clc", "md", "del", "erase", "rd", "rmdir", "move", "copy", "ren",
]);

/** MCP tools are named mcp__<server>__<tool>. */
export function isMcpTool(toolName) {
	return String(toolName ?? "").toLowerCase().startsWith("mcp__");
}

/** Tools whose `command` is executed by a shell (MCP tools never are). */
export function isShellTool(toolName) {
	if (isMcpTool(toolName)) return false;
	return SHELL_TOOL_NAME_RE.test(String(toolName ?? "").toLowerCase());
}

/**
 * The shell whose comments a tool's `command` may leave out of the analysis, or null when its shell is not known. Only a tool
 * that is named for its shell says so: `Bash` runs bash (Claude Code needs Git Bash for it), `PowerShell` runs PowerShell. The
 * generic shell tools (`shell`, `terminal`, `run_command`), Monitor and MCP servers run whatever the host or the server picks
 * (cmd.exe, on Windows), so their text is read whole: a comment mistaken for code is a false alarm, code mistaken for a comment
 * is a bypass.
 */
export function shellCommentSyntax(toolName) {
	if (isMcpTool(toolName)) return null;
	const parts = String(toolName ?? "").toLowerCase().split(/[_\-.]+/);
	if (parts.includes("bash")) return "posix";
	if (parts.includes("powershell") || parts.includes("pwsh")) return "powershell";
	return null;
}

// A template committed on purpose, whatever stage it is for: `.env.example`, `.env.local.sample`, `.env.template`, `.env.dist`.
const ENV_TEMPLATE = /^\.env(?:\.[^/]*)?\.(?:example|sample|template|dist)$/;

/**
 * Whether a path names a `.env`-style file that may hold secrets, the files the env.write gate guards: `.env`,
 * `.env.<anything>` (`.env.local`, `.env.production`) and direnv's `.envrc`, but not a template (ENV_TEMPLATE); a
 * `.env.<x>/` folder guards what is in it, as before. Case-insensitive, `\` or `/`.
 */
export function namesSecretEnvFile(path) {
	const parts = String(path ?? "").replaceAll("\\", "/").toLowerCase().split("/");
	const last = parts.length - 1;
	return parts.some((part, index) => {
		if (index < last) return part.startsWith(".env.");
		return part === ".env" || part === ".envrc" || (part.startsWith(".env.") && !ENV_TEMPLATE.test(part));
	});
}

/**
 * Tools whose `description` is prose about the call, never a stand-in for a missing `command` (on the shell tools of some
 * hosts a lone `description` is read as the command): an MCP tool's, since issue trackers and calendars have one, and Monitor's,
 * which labels the watch (a `ws` source has no command at all). Text there that mentions `rm -rf` or `git push` is not a command.
 */
function hasProseDescription(toolName) {
	return isMcpTool(toolName) || String(toolName ?? "").toLowerCase() === "monitor";
}

// The sed/perl in-place regexes below backtrack quadratically on a long run of
// whitespace or of repeated words (1.8 s at 48 KB), so past this size they are
// replaced by a linear check.
const IN_PLACE_REGEX_MAX_CHARS = 8192;

export function isLikelyShellMutation(toolName, commandText) {
	if (!isShellTool(toolName)) return false;
	const raw = String(commandText ?? "");
	// Text over the analysis limit is refused before it can run: skip the heuristics
	// below and report a likely write.
	if (raw.length > COMMAND_ANALYSIS_LIMITS.maxCommandChars) return true;
	// A comment is not a write (`ls # rm -rf build`), where the shell is known to ignore it.
	const text = stripComments(raw, shellCommentSyntax(toolName));
	// Quotes nested too deep to read are refused by the analysis: report a likely write, as for over-long text.
	if (text === null) return true;
	const command = text.toLowerCase();
	if (!command.trim()) return false;
	// Best-effort common mutation detection only; this is not a sandbox.
	if (/\b(tee|touch|mkdir|rmdir|rm|mv|cp|truncate)\b/.test(command)) return true;
	if (command.length > IN_PLACE_REGEX_MAX_CHARS) {
		// Too long for the exact check: any sed or perl invocation counts as an in-place edit.
		if (/\b(sed|perl)\s/.test(command)) return true;
	} else {
		if (/\bsed\s+[^\n;|&]*-i(?:\s|$)/.test(command)) return true;
		if (/\bperl\s+[^\n;|&]*-p?i(?:\s|$)/.test(command)) return true;
	}
	if (/\bgit\s+(add|commit|checkout|switch|restore|reset|clean|rm|mv)\b/.test(command)) return true;
	if (/\b(npm|pnpm|yarn|bun)\s+(install|add|remove|uninstall|update|upgrade)\b/.test(command)) return true;
	// The rest is read last and by position, which takes a parse: a redirect to a file (not to a null sink such as `2>$null` or
	// `2>/dev/null`), a PowerShell cmdlet or alias where a command goes (`{ del a }` and `$x = md d` are writes, `Get-Help Remove-Item`
	// and `echo sc` are not) and a writer's output option (`Invoke-WebRequest -OutFile`, `Expand-Archive`, `curl -o`).
	const analysis = analyzeCommand(text);
	return Boolean(analysis.limitExceeded) || commandWritesFiles(analysis, WRITE_COMMANDS);
}

export function readTaskGate(cwd) {
	const ctx = resolveExecutionContext({ cwd, createIfMissing: false, host: "legacy-gate" });
	if (!ctx.workspaceRoot && !existsSync(join(cwd, ".heli-harness", "HARNESS.md"))) return null;
	if (!ctx.workspaceRoot) {
		return null;
	}
	return readTaskGateForContext(ctx);
}

export function readPlanGate(cwd) {
	const ctx = resolveExecutionContext({ cwd, createIfMissing: false, host: "legacy-gate" });
	if (!ctx.workspaceRoot) return null;
	return readPlanGateForContext(ctx);
}

/**
 * Denial reasons reference `heli <cmd>`, but the CLI is often not on PATH in
 * agent sessions. Point at the workspace-embedded copy so the remedy always works.
 */
export function withCliHint(reason) {
	if (!reason || !/`heli /.test(reason)) return reason;
	return `${reason}\n(heli not on PATH? Run: node .heli-harness/heli.mjs <command> from the workspace root.)`;
}

function taskRiskTier(ctx) {
	const taskPath = ctx?.taskPaths?.currentTaskMd;
	if (!taskPath || !existsSync(taskPath)) return "S1";
	return field(readFileSync(taskPath, "utf8"), "Risk tier") || "S1";
}

/**
 * Idempotency key for grant consumption (issue #35): one host tool call may run
 * several identical hook sets (Grok global + plugin), each re-evaluating the same
 * tool call. Grok's documented PreToolUse payload always carries toolUseId and
 * sessionId. Keyed only when both are present: a payload without identity cannot
 * be trusted to dedupe, so it consumes as before.
 */
function grantCallKey(ctx, action, env, place = null) {
	const payload = ctx?.hookPayload && typeof ctx.hookPayload === "object" ? ctx.hookPayload : null;
	if (!payload) return null;
	const toolCallId = String(payload.toolUseId || payload.tool_use_id || "").trim();
	const hostSessionId = String(payload.sessionId || payload.session_id || "").trim();
	if (!toolCallId || !hostSessionId) return null;
	// One call that pushes two repositories needs a grant for each: the key tells their uses apart.
	const extra = place?.keyed ? `|${resourceIdForWorktree(place.worktree)}` : "";
	return hashText(`${hostSessionId}|${toolCallId}|${action}${extra}`);
}

/**
 * ` --resource <folder>` for the `heli grant issue` a deny asks for, when the call is checked against a worktree other than
 * the workspace root's (a repository nested in the workspace): a grant issued from the root would be for the root, and the
 * agent would be refused again. Empty otherwise, where the plain command already names the right resource.
 */
function grantResourceFlag(ctx, place = defaultPlace(ctx)) {
	const worktree = place.worktree;
	if (!worktree || !place.workspaceRoot) return "";
	if (resourceIdForWorktree(worktree) === resourceIdForWorktree(resolveWorktreeRoot(place.workspaceRoot))) return "";
	return ` --resource ${/^[\w@%+=:,./\\-]+$/.test(worktree) ? worktree : JSON.stringify(worktree)}`;
}

/**
 * Where an approval is checked: the worktree its grant is for and the Heli workspace whose grant store holds that grant
 * (null: no Heli workspace governs it). For most calls that is the folder the hook runs in; a remote git write is checked
 * where it lands (see remoteWritePlaces).
 */
function defaultPlace(ctx) {
	return { worktree: ctx.worktreeRoot || ctx.workspaceRoot, workspaceRoot: ctx.workspaceRoot || null, resolved: true, keyed: false };
}

/** `target`: what the call does beyond its action, for a grant with a constraint (see resolvePushTargets). */
function grantRequest(ctx, action, env, target = null, place = defaultPlace(ctx)) {
	return {
		action,
		sessionId: ctx.sessionId || null,
		resource: {
			type: "worktree",
			id: resourceIdForWorktree(place.worktree),
		},
		target,
		env,
	};
}

// A here-document whose delimiter is not quoted (`<<EOF`, `<<-EOF`): bash runs `...` and $(...) in its body.
const UNQUOTED_HEREDOC = /<<-?[ \t]*[A-Za-z_][\w-]*/;

/**
 * For a hard deny of text written through a here-document: when its delimiter is unquoted, the shell really runs the
 * backticks and `$(...)` in the body (Markdown code spans are backticks), so the text is commands; say how to write it as data.
 */
function heredocHint(command) {
	if (!UNQUOTED_HEREDOC.test(String(command ?? ""))) return "";
	return "If this is text being written to a file: an unquoted here-document (`<<EOF`) makes the shell run every `...` and $(...) in its body, so this text would run. Quote the delimiter (`<<'EOF'`) or write the file with the file-editing tool.";
}

/** A `cd`/`git -C` word as a path, or null when only the shell could say where it points (`$DIR`, `~user`, `*`, `cd -`). */
function literalDirectory(word, env) {
	const text = String(word ?? "");
	if (!text || text === "-" || /[$`*?[\]{}]/.test(text)) return null;
	if (text === "~" || text.startsWith("~/")) {
		const home = env.HOME || env.USERPROFILE;
		return home ? `${home}${text.slice(1)}` : null;
	}
	return text.startsWith("~") ? null : text;
}

/** The first of `folders` with a remote whose URL ends in `owner/name` of `slug` (`gh -R owner/name`, `host/owner/name`). */
function folderWithRemote(slug, folders) {
	const parts = String(slug ?? "").toLowerCase().replace(/\.git$/, "").split("/").filter(Boolean);
	if (parts.length < 2) return null;
	const ownerName = parts.slice(-2).join("/");
	for (const folder of folders) {
		const remotes = gitOutput(folder, ["remote", "-v"]);
		for (const line of String(remotes || "").split("\n")) {
			const url = String(line.split(/\s+/)[1] || "").toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
			if (url.endsWith(`/${ownerName}`) || url.endsWith(`:${ownerName}`)) return folder;
		}
	}
	return null;
}

/** The registered repositories of a Heli workspace, as absolute folders. */
function workspaceRepoFolders(workspaceRoot, env) {
	if (!workspaceRoot) return [];
	try {
		return listWorkspaceRepos(workspaceRoot, { env }).map((repo) => resolve(workspaceRoot, repo.path));
	} catch {
		return [];
	}
}

/**
 * Where a command's remote git writes land, one place per repository: the folder each runs in after the `cd`s before it and
 * its `git -C` options, or for `gh`/`glab -R owner/name` the local clone (the folder's own repository, or one the workspace
 * lists) with that remote. Its grant is the grant of that repository, found in the Heli workspace that holds it, whatever
 * folder the agent's shell is in. A place Heli cannot read (`git -C "$DIR"`, a folder that does not exist, an -R with no
 * local clone) is checked where the hook runs, as before, and marked unresolved.
 */
function remoteWritePlaces(commandPolicy, ctx, baseCwd, env) {
	const here = { ...defaultPlace(ctx), resolved: false };
	const places = new Map();
	for (const location of remoteGitWriteLocations(commandPolicy.analysis)) {
		let dir = baseCwd;
		for (const word of location.dirs) {
			const literal = literalDirectory(word, env);
			dir = literal === null ? null : resolve(dir, literal);
			if (dir === null) break;
		}
		if (dir && !isDirectory(dir)) dir = null;
		if (dir && location.repo) {
			const governing = findWorkspaceRoot(dir) || ctx.workspaceRoot;
			dir = folderWithRemote(location.repo, [resolveWorktreeRoot(dir), ...workspaceRepoFolders(governing, env)]);
		}
		const place = dir ? { worktree: resolveWorktreeRoot(dir), workspaceRoot: findWorkspaceRoot(dir), resolved: true } : here;
		places.set(resourceIdForWorktree(place.worktree), place);
	}
	if (!places.size) places.set(resourceIdForWorktree(here.worktree), here);
	const keyed = places.size > 1;
	return [...places.values()].map((place) => ({ ...place, keyed }));
}

/** git's trimmed output in a folder, or null when it fails. */
function gitOutput(cwd, args) {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5000 });
	return result.status === 0 ? String(result.stdout || "").trim() || null : null;
}

/**
 * Where a command's remote git writes land, for a grant limited to some branches (an approved run's): `[{ remote,
 * branch, force }]`, asking git in the worktree for what the command leaves to it (a bare `git push` goes to `@{push}`,
 * `HEAD` is the current branch). null when any write cannot be placed on a named branch: `gh pr merge` (its base branch),
 * `--tags`, `--all`, a deletion, a ref outside refs/heads, a remote git's configuration does not name. A dry run lands nowhere.
 */
function resolvePushTargets(commandPolicy, ctx) {
	if ((commandPolicy?.remoteGitWrites || []).some((form) => form !== "git push")) return null;
	const worktree = ctx.worktreeRoot || ctx.workspaceRoot;
	if (!worktree) return null;
	const targets = [];
	for (const push of commandPolicy?.pushDestinations || []) {
		if (push.dryRun) continue;
		if (push.wide) return null;
		if (!push.refspecs.length) {
			const upstream = gitOutput(worktree, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{push}"]);
			const slash = upstream ? upstream.indexOf("/") : -1;
			if (slash <= 0 || (push.remote && push.remote !== upstream.slice(0, slash))) return null;
			targets.push({ remote: upstream.slice(0, slash), branch: upstream.slice(slash + 1), force: push.force });
			continue;
		}
		for (const spec of push.refspecs) {
			const plain = spec.replace(/^\+/, "");
			if (!push.remote || plain.startsWith(":")) return null;
			let branch = plain.includes(":") ? plain.slice(plain.indexOf(":") + 1) : plain;
			if (branch === "HEAD" || branch === "@") branch = gitOutput(worktree, ["symbolic-ref", "--short", "-q", "HEAD"]);
			if (!branch) return null;
			if (branch.startsWith("refs/heads/")) branch = branch.slice("refs/heads/".length);
			else if (branch.startsWith("refs/")) return null;
			targets.push({ remote: push.remote, branch, force: push.force || spec.startsWith("+") });
		}
	}
	return targets;
}

/**
 * Read-only: the grant each action would consume, in order, counting the uses an earlier
 * action of the same call takes (one `once` grant pays for one action). null means no usable
 * grant is left for that action. Never consumes a use. `targets[i]` goes with `actions[i]`.
 */
function findScopedGrants(ctx, actions, env = process.env, targets = [], places = []) {
	const found = actions.map(() => null);
	// Each workspace's grant store is planned on its own (a once grant is counted against the requests of its own store).
	const byWorkspace = new Map();
	actions.forEach((action, index) => {
		const place = places[index] ?? defaultPlace(ctx);
		if (!place.workspaceRoot) return;
		if (!byWorkspace.has(place.workspaceRoot)) byWorkspace.set(place.workspaceRoot, []);
		byWorkspace.get(place.workspaceRoot).push(index);
	});
	for (const [workspaceRoot, indexes] of byWorkspace) {
		try {
			const planned = findUsableGrants(workspaceRoot, indexes.map((index) => {
				const place = places[index] ?? defaultPlace(ctx);
				return {
					...grantRequest(ctx, actions[index], env, targets[index] ?? null, place),
					callKey: grantCallKey(ctx, actions[index], env, place),
				};
			}), { env });
			indexes.forEach((index, at) => {
				found[index] = planned[at];
			});
		} catch {
			// Malformed local grant state fails closed (no grant).
		}
	}
	return found;
}

/** Consume one use; call only once the final decision is allow. */
function consumeScopedGrant(ctx, action, env = process.env, target = null, place = defaultPlace(ctx)) {
	if (!place.workspaceRoot || !action) return null;
	try {
		return consumeApplicableGrant(place.workspaceRoot, {
			...grantRequest(ctx, action, env, target, place),
			callKey: grantCallKey(ctx, action, env, place),
		});
	} catch {
		// Grant-store contention fails closed.
		return null;
	}
}

function structuredHeliAction(toolInput) {
	const action = toolInput?.heli_action ?? toolInput?.heliAction ?? toolInput?.metadata?.heli_action;
	return action && typeof action === "object" && !Array.isArray(action) ? action : null;
}

const OWNERSHIP_RECOVERY = Object.freeze({
	NO_SESSION: { recoverability: "SELF_RECOVERABLE", nextAction: "Establish the host/session identity Heli requested, then retry once." },
	UNBOUND_SESSION: { recoverability: "SELF_RECOVERABLE", nextAction: "Attach the current session to the intended task in write mode, then retry once." },
	NOT_WRITE_MODE: { recoverability: "HUMAN_REQUIRED", nextAction: "Confirm that this review/observe session should become a writer before changing its mode." },
	RESOURCE_WRITER_HELD: { recoverability: "HUMAN_REQUIRED", nextAction: "Continue with the current writer, close/release it, use another worktree, or explicitly approve takeover." },
	WORKTREE_WRITER_HELD: { recoverability: "HUMAN_REQUIRED", nextAction: "Continue with the current writer, close/release it, use another worktree, or explicitly approve takeover." },
	LEASE_HELD: { recoverability: "HUMAN_REQUIRED", nextAction: "Continue with the lease owner, close/release it, use another worktree, or explicitly approve takeover." },
	STALE_RESOURCE_AUTHORITY: { recoverability: "HUMAN_REQUIRED", nextAction: "Inspect the stale owner and explicitly approve takeover before replacing another actor's authority." },
	STALE_LEASE: { recoverability: "HUMAN_REQUIRED", nextAction: "Inspect the stale owner and explicitly approve takeover before replacing another actor's authority." },
	MUTATION_CONFLICT: { recoverability: "HUMAN_REQUIRED", nextAction: "Wait for the active writer to finish, change a non-overlapping path, or explicitly approve takeover of this live mutation." },
	MALFORMED_LEASE: { recoverability: "HARD_DENY", nextAction: "Run heli doctor/status and repair the malformed authority state before attempting more writes." },
	RESOURCE_UNRESOLVED: { recoverability: "HARD_DENY", nextAction: "Resolve the worktree/resource identity before attempting more writes." },
	LEASE_LOCK_DIR_EXISTS: { recoverability: "HARD_DENY", nextAction: "Inspect and repair the orphaned lock state before attempting more writes." },
	LEASE_RACE: { recoverability: "SELF_RECOVERABLE", nextAction: "Refresh status/authority once; retry only if the authority state changed." },
});

// A live write conflict with a short lease (flow mode's mutation lease lapses 30 s after the holder's last write) is
// usually over before a human could answer: the agent waits it out and retries once, and asks only if the same blocker
// is back. A longer hold (strict mode's resource lease, a task lease) still needs the user.
const SHORT_HOLD_CODES = new Set(["MUTATION_CONFLICT", "RESOURCE_WRITER_HELD"]);
const SHORT_HOLD_SECONDS = 60;

/** Seconds until a conflicting lease lapses when that is soon, else null. */
function shortHoldSeconds(lease) {
	const expires = Date.parse(lease?.expiresAt || "");
	if (!Number.isFinite(expires)) return null;
	const seconds = Math.ceil((expires - Date.now()) / 1000);
	return seconds >= 0 && seconds <= SHORT_HOLD_SECONDS ? seconds : null;
}

function ownershipRecovery(decision, ctx) {
	const code = decision?.code || "GOVERNANCE_DENIED";
	const authority = decision?.authority || decision?.lease || null;
	const lapse = SHORT_HOLD_CODES.has(code) ? shortHoldSeconds(authority) : null;
	const retryAfterSeconds = lapse === null ? null : lapse + 1;
	const spec = retryAfterSeconds !== null
		? {
			recoverability: "SELF_RECOVERABLE",
			nextAction: `The other session's lease lapses in about ${retryAfterSeconds}s unless it writes again: wait that long, then retry once. If the retry is refused with this same Blocker, that session is still working here: ask the user whether to wait for it, move one of you to another git worktree, or approve a takeover.`,
		}
		: OWNERSHIP_RECOVERY[code] || {
			recoverability: "SELF_RECOVERABLE",
			nextAction: "Inspect heli status and heli explain authority before deciding whether to retry.",
		};
	const resourceId = authority?.resource?.id || (ctx?.worktreeRoot ? resourceIdForWorktree(ctx.worktreeRoot) : null);
	const holderSessionId = authority?.sessionId || null;
	const fingerprint = `heli-block-${hashText([
		code,
		resourceId || "",
		holderSessionId || "",
		ctx?.taskId || "",
		ctx?.sessionId || "",
	].join("|")).slice(0, 16)}`;
	return {
		recoverability: spec.recoverability,
		retryable: false,
		nextAction: spec.nextAction,
		blockerFingerprint: fingerprint,
		...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
	};
}

// What an agent does with each kind of deny. Only a decision that is the user's makes it ask, and even then it keeps
// working on what does not need the decision: a deny is a blocked call, not a reason to end the turn.
const RECOVERY_CONDUCT = Object.freeze({
	SELF_RECOVERABLE: "You can clear this yourself: take the next action, then continue the task. There is no need to stop or ask the user.",
	HUMAN_REQUIRED: "Do not try alternate write commands to get around this block. Ask the user once for this decision, and until they answer keep working on the parts of the task that do not need it.",
	HARD_DENY: "Do not retry this or work around it; continue the task another way. If it cannot be done without this, tell the user why.",
});

function withRecoveryGuidance(reason, recovery) {
	return [
		reason,
		`Heli recovery: ${recovery.recoverability}.`,
		recovery.retryAfterSeconds ? `Retry unchanged action: once, after about ${recovery.retryAfterSeconds}s.` : "Retry unchanged action: NO.",
		`Next action: ${recovery.nextAction}`,
		`Blocker: ${recovery.blockerFingerprint}`,
		RECOVERY_CONDUCT[recovery.recoverability] ?? RECOVERY_CONDUCT.SELF_RECOVERABLE,
	].join("\n");
}

const GRANT_RECOVERY = { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to run the `heli grant issue` command above in their own terminal, then retry once." };
const DIAGNOSIS_RECOVERY = { recoverability: "SELF_RECOVERABLE", nextAction: "Record what the reason asks with `heli diagnosis` (route, checkpoint or root-cause evidence), then retry." };
// Who can lift every other deny, and what to do next (ownership denies carry OWNERSHIP_RECOVERY).
const DENY_RECOVERY = Object.freeze({
	TIER_BLOCKED: { recoverability: "HARD_DENY", nextAction: "Do not run this command or an equivalent; reach the goal another way." },
	HELI_STATE_PROTECTED: { recoverability: "HARD_DENY", nextAction: "Leave Heli's own state alone; Heli CLI commands change it, and approvals come from the user's terminal." },
	HELI_HOOKS_PROTECTED: { recoverability: "HARD_DENY", nextAction: "Leave the hook and Heli settings as they are." },
	HELI_POLICY_PROTECTED: { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to make this change to the project's Heli governance files themselves." },
	REMOTE_PUSH_DENIED: GRANT_RECOVERY,
	ENV_WRITE_DENIED: GRANT_RECOVERY,
	TIER_APPROVAL_REQUIRED: GRANT_RECOVERY,
	GRANT_NO_LONGER_AVAILABLE: { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to issue a new grant, then retry once." },
	COMMAND_TOO_COMPLEX: { recoverability: "SELF_RECOVERABLE", nextAction: "Split the command into smaller ones (several `git add` calls, or a folder instead of many files), or write large file content with the Write or Edit tool." },
	COMMAND_UNPARSEABLE: { recoverability: "SELF_RECOVERABLE", nextAction: "Send the command as plain text." },
	MCP_INPUT_TOO_COMPLEX: { recoverability: "SELF_RECOVERABLE", nextAction: "Split the call into smaller ones." },
	COMMAND_RULES_UNAVAILABLE: { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to restore the rules file (`heli update`); file edits still work meanwhile." },
	DIAGNOSIS_REROUTE_REQUIRED: DIAGNOSIS_RECOVERY,
	SUBSYSTEM_CHECKPOINT_REQUIRED: DIAGNOSIS_RECOVERY,
	ROOT_CAUSE_EVIDENCE_REQUIRED: DIAGNOSIS_RECOVERY,
	RETRY_JUSTIFICATION_REQUIRED: { recoverability: "SELF_RECOVERABLE", nextAction: "Change something material or gather new evidence before running the costly action again, and say so in its heli_action." },
	HUMAN_APPROVAL_REQUIRED: { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to approve repeating this production/S3 action." },
	DIAGNOSIS_STATE_INVALID: { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to repair the task's diagnosis state (`heli diagnosis show`)." },
});

/** The recovery for a deny that has none yet: by its code, and for a task gate by who may edit the task record. */
function denyRecovery(result) {
	if (result.code === "TASK_GATE") {
		// A linked task record is protected Heli state; an embedded one is the agent's own narrative file.
		return result.ctx?.workspaceRoot && isLinkedWorkspace(result.ctx.workspaceRoot)
			? { recoverability: "HUMAN_REQUIRED", nextAction: "Ask the user to review the task's failed attempts and reset them, or end the work record." }
			: { recoverability: "SELF_RECOVERABLE", nextAction: "Write the diagnosis the reason asks for, update the task's failed-attempt record, then continue." };
	}
	return DENY_RECOVERY[result.code] || {
		recoverability: "SELF_RECOVERABLE",
		nextAction: "Read the reason above, inspect `heli status`, and change the approach before retrying.",
	};
}

function withDenyRecovery(result) {
	const recovery = denyRecovery(result);
	return {
		...result,
		recoverability: recovery.recoverability,
		retryable: false,
		nextAction: recovery.nextAction,
		reason: [result.reason, `Heli recovery: ${recovery.recoverability}.`, `Next action: ${recovery.nextAction}`, RECOVERY_CONDUCT[recovery.recoverability]].join("\n"),
	};
}

function ownershipDeniedResult(decision, ctx, coverage) {
	const recovery = ownershipRecovery(decision, ctx);
	return {
		deny: true,
		reason: withCliHint(withRecoveryGuidance(decision.reason, recovery)),
		code: decision.code,
		ctx,
		coverage,
		...recovery,
	};
}

/**
 * The fail-closed denial for an MCP input Heli refuses to read (see mcp-input.mjs): hosts treat a hook that times out as an
 * allow, so an input too large to check in time is refused, never checked in part.
 */
function mcpInputTooComplexReason(message) {
	return `Heli-Harness could not evaluate this action (MCP_INPUT_TOO_COMPLEX: ${message}); denying (fail-closed). An MCP call this large cannot be checked against Heli's protected state in time; split it into smaller calls.`;
}

export function isYoloActive(cwd = process.cwd(), env = process.env) {
	const ctx = resolveExecutionContext({
		cwd,
		environment: env,
		createIfMissing: false,
		host: "yolo-check",
	});
	return resolveYolo({
		workspaceRoot: ctx.workspaceRoot || findWorkspaceRoot(cwd) || cwd,
		cwd,
		taskId: ctx.taskId,
		sessionId: ctx.sessionId,
		env,
		legacyMode: ctx.legacyMode,
	});
}

export function allowGitPush(cwd = process.cwd(), env = process.env) {
	const ctx = resolveExecutionContext({ cwd, environment: env, createIfMissing: false, host: "yolo-check" });
	return allowGitPushScoped({
		workspaceRoot: ctx.workspaceRoot || cwd,
		cwd,
		taskId: ctx.taskId,
		sessionId: ctx.sessionId,
		env,
		legacyMode: ctx.legacyMode,
	});
}

export function allowEnvWrite(cwd = process.cwd(), env = process.env) {
	const ctx = resolveExecutionContext({ cwd, environment: env, createIfMissing: false, host: "yolo-check" });
	return allowEnvWriteScoped({
		workspaceRoot: ctx.workspaceRoot || cwd,
		cwd,
		taskId: ctx.taskId,
		sessionId: ctx.sessionId,
		env,
		legacyMode: ctx.legacyMode,
	});
}

/**
 * The PreToolUse decision (see decidePreToolUse). Every deny carries who can lift it (`recoverability`: SELF_RECOVERABLE,
 * HUMAN_REQUIRED or HARD_DENY), the next action, and what the agent does meanwhile, in its fields and in its reason.
 */
export function evaluatePreToolUse(options) {
	const result = decidePreToolUse(options);
	return result?.deny && !result.recoverability ? withDenyRecovery(result) : result;
}

function decidePreToolUse({
	cwd,
	toolName = "",
	toolInput = {},
	writeToolNames = DEFAULT_FILE_WRITE_TOOL_NAMES,
	host = "unknown",
	hookPayload = null,
	env = process.env,
} = {}) {
	// PreToolUse must NOT mint a new session on every call — that recreates
	// global last-writer pollution via session spam. Resume via HELI_SESSION_ID,
	// external host id mapping, or worktree binding only.
	let ctx = resolveExecutionContext({
		cwd,
		environment: env,
		hookPayload: hookPayload || { tool_name: toolName, tool_input: toolInput },
		host,
		createIfMissing: false,
		refreshLeaseOnResolve: false,
	});

	// A `command` given as an argv list (Codex's shell tool) is read as the shell-quoted join of
	// its elements, not as their comma-joined text: the floor, the push gate and the mutation
	// checks all work on shell text. A list holding anything but strings is refused below.
	const argv = Array.isArray(toolInput?.command) ? argvCommandText(toolInput.command) : null;
	if (argv && !argv.error) toolInput = { ...toolInput, command: argv.text };

	const baseCwd = cwd || process.cwd();
	const name = String(toolName);
	// An MCP input is server-defined and has no size limit: it is read once, within limits, before anything else looks at it.
	const mcp = isMcpTool(name) ? readMcpInput(toolInput) : null;
	if (mcp?.tooLarge) {
		return { deny: true, hardDeny: true, code: "MCP_INPUT_TOO_COMPLEX", reason: mcpInputTooComplexReason(mcp.tooLarge.message), ctx };
	}
	// One cache for every path this call classifies: it saves lookups, and it counts them against the budget of an MCP call.
	const pathCache = new Map();
	if (mcp) pathCache.maxLookups = MCP_INPUT_LIMITS.maxLookups;
	const rawCommand = String(toolInput?.command ?? (hasProseDescription(toolName) ? undefined : toolInput?.description) ?? "");
	const rawPaths = [...pathsFrom(toolInput), ...patchPathsFrom(rawCommand)];
	const paths = rawPaths.map((path) => path.replaceAll("\\", "/").toLowerCase());

	const shellMutation = isLikelyShellMutation(name, rawCommand);
	const isWrite = isFileMutationTool(name, { paths, writeToolNames }) || shellMutation;
	if (isWrite && ctx.workspaceRoot && !ctx.session && isLinkedWorkspace(ctx.workspaceRoot)) {
		const profile = readGovernanceProfile(ctx.workspaceRoot, { env });
		if (profile !== "strict") {
			ctx = resolveExecutionContext({
				cwd: baseCwd,
				environment: env,
				hookPayload: hookPayload || { tool_name: toolName, tool_input: toolInput },
				host,
				createIfMissing: true,
				sessionMode: "write",
				recoverStale: true,
			});
			ctx.runtimeDegraded = true;
		}
	}
	// Only narrative state files skip the ownership gate (see isTaskStateWriteForContext), and only a write needs it.
	const taskStateOnly = isWrite && isTaskStateWriteForContext(ctx, rawPaths, { cwd: baseCwd, env, cache: pathCache });
	let ownershipDecision = null;

	// A command list that cannot be read as words could hide anything: refuse it, beyond YOLO.
	// (File-editing tools are not analyzed, see below.)
	if (argv?.error && !isFileWriteToolName(name, writeToolNames)) {
		return { deny: true, hardDeny: true, code: "COMMAND_UNPARSEABLE", reason: argv.reason, ctx };
	}

	// Command rules: EVERY rule is evaluated (built-in floor + workspace file).
	// Any T6 match is a hard deny that dominates authority, grants, YOLO and
	// HELI_ALLOW_COMMAND, so it runs before ownership and before YOLO.
	//
	// They read commands, not the content of file-editing tools: an `apply_patch` or
	// `Write` carries data being written (a Makefile line `rm -rf build`, a 100 KB file),
	// never a command being run. A tool is one of these by NAME, from the list that marks
	// it a file writer; any other tool that carries `command` text stays analyzed, whatever
	// its name suggests. Paths are still read from the input above and every write check
	// below still runs.
	const commandPolicy = rawCommand.trim() && !isFileWriteToolName(name, writeToolNames)
		? evaluateCommandRules(ctx.workspaceRoot, rawCommand, env, { comments: shellCommentSyntax(name) })
		: null;
	// A command too large or too deeply nested to analyze quickly is refused: hosts
	// treat a hook that times out as an allow, and unanalyzed text could hide a T6.
	if (commandPolicy?.limitExceeded) {
		return {
			deny: true,
			hardDeny: true,
			code: "COMMAND_TOO_COMPLEX",
			reason: commandPolicy.limitExceeded.reason,
			ctx,
		};
	}
	if (commandPolicy?.hardDenies.length) {
		return {
			deny: true,
			hardDeny: true,
			code: "TIER_BLOCKED",
			ruleId: commandPolicy.hardDenies[0].id,
			ruleIds: commandPolicy.hardDenies.map((match) => match.id),
			reason: [...commandPolicy.hardDenies.map(hardDenyReason), heredocHint(rawCommand)].filter(Boolean).join("\n"),
			ctx,
		};
	}

	// Heli's own authority state is never agent-writable: not by the lease
	// holder, not under YOLO. Structured writes are checked by their paths,
	// shell commands by the paths they write, move or delete.
	const pathScope = { workspaceRoot: ctx.workspaceRoot, cwd: baseCwd, env, cache: pathCache };
	// MCP tools: server-defined inputs, so every path-like value is checked.
	const structuredPaths = mcp ? [...new Set([...rawPaths, ...mcp.paths.map((path) => path.text)])] : rawPaths;
	// A command is read for the files it writes wherever it runs: in a shell tool, or in an MCP tool that carries one (a shell
	// server). That MCP tool is still not a shell: it is not guessed at as a write, and not refused for a missing rules file.
	const runsCommand = Boolean(commandPolicy) && (isShellTool(name) || isMcpTool(name));
	if (runsCommand && mcp && mcp.directories.length > MCP_INPUT_LIMITS.maxDirectories) {
		return { deny: true, hardDeny: true, code: "MCP_INPUT_TOO_COMPLEX", reason: mcpInputTooComplexReason(`the number of directory values in a call that carries a command is over the limit of ${MCP_INPUT_LIMITS.maxDirectories}`), ctx };
	}
	let structuredEntries;
	let shellEntries;
	try {
		structuredEntries = mcp || isWrite ? classifyToolPaths(structuredPaths, pathScope) : [];
		shellEntries = [];
		if (runsCommand) {
			// The command runs in the folder the call names (`cwd`, `root`, ...) as well as where the hook started.
			const targets = shellWriteTargets(commandPolicy.analysis);
			shellEntries = classifyShellWriteTargets(targets, pathScope);
			for (const directory of mcp?.directories ?? []) {
				const base = normalizePolicyPath(directory, { cwd: baseCwd, env, cache: pathCache })?.path ?? resolve(baseCwd, directory);
				shellEntries.push(...classifyShellWriteTargets(targets, { ...pathScope, cwd: base }));
			}
		}
	} catch (error) {
		if (error?.code !== "PATH_LOOKUP_BUDGET") throw error;
		return { deny: true, hardDeny: true, code: "MCP_INPUT_TOO_COMPLEX", reason: mcpInputTooComplexReason(error.message), ctx };
	}
	const protectedEntry = [...structuredEntries, ...shellEntries].find((entry) => entry.kind === "authority");
	if (protectedEntry) {
		return { deny: true, hardDeny: true, code: "HELI_STATE_PROTECTED", reason: protectedWriteReason(protectedEntry, { mcp: Boolean(mcp) }), ctx };
	}
	// A linked project's rules, policies and binding: an agent may not change the rules it runs under, YOLO or not. Reading
	// them is fine, so an MCP call counts only for the paths it writes (as for `.env` below); a file tool here is a write.
	const mcpWritten = mcp
		? new Set(isWrite || mcpToolWrites(name) || mcp.hasContentKey ? structuredPaths : mcp.paths.filter((path) => path.destination).map((path) => path.text))
		: null;
	const policyEntry = [...structuredEntries.filter((entry) => !mcpWritten || mcpWritten.has(entry.raw)), ...shellEntries]
		.find((entry) => entry.kind === "policy");
	if (policyEntry) {
		return { deny: true, hardDeny: true, code: "HELI_POLICY_PROTECTED", reason: protectedPolicyReason(policyEntry), ctx };
	}
	const settingsEntry = [...structuredEntries, ...shellEntries].find((entry) => entry.kind === "claude-settings");
	if (settingsEntry) {
		// A shell command is read whole, and for the assignments jq and PowerShell make; a file tool by the text it puts in the
		// file (not the text it replaces). An MCP tool that carries a command is read both ways: the assignments in its command
		// and every string the call carries (its content, too).
		const loose = isShellTool(name) || runsCommand;
		const written = isShellTool(name) ? rawCommand : settingsContentOf(toolInput);
		if (disablesClaudeHooks(written, { loose })) {
			return {
				deny: true,
				hardDeny: true,
				code: "HELI_HOOKS_PROTECTED",
				reason:
					"Heli-Harness blocks settings changes that disable Claude Code hooks or the Heli plugin (disableAllHooks / enabledPlugins). Ask the user to change Claude settings themselves.",
				ctx,
			};
		}
		// The env block of a settings file can reach Heli's hooks: HELI_YOLO or a relocated grant store is self-approval.
		const heliVariables = heliEnvironmentKeys(written, { loose });
		if (heliVariables.length) {
			return { deny: true, hardDeny: true, code: "HELI_STATE_PROTECTED", reason: protectedEnvironmentReason(settingsEntry, heliVariables), ctx };
		}
	}

	// Ownership gates — NEVER bypassed by YOLO.
	if (isWrite && !taskStateOnly) {
		const foreignPaths = [
			...structuredPaths,
			...shellEntries.map((entry) => entry.normalized).filter(Boolean),
		];
		const foreign = evaluateForeignWorktreeWrite(ctx, foreignPaths, { cwd: baseCwd });
		if (foreign.deny) {
			return ownershipDeniedResult(
				foreign,
				ctx,
				shellMutation ? "shell-mutation-best-effort" : "structured-write",
			);
		}
		ownershipDecision = evaluateOwnershipGate(ctx, {
			isWrite: true,
			mutationPaths: foreignPaths,
			toolUseId: hookPayload?.toolUseId || hookPayload?.tool_use_id || toolInput?.toolUseId || null,
			env,
		});
		if (ownershipDecision.deny) {
			return ownershipDeniedResult(
				ownershipDecision,
				ctx,
				shellMutation ? "shell-mutation-best-effort" : "structured-write",
			);
		}
	}

	if (isWrite && !taskStateOnly && ctx.concurrentMode && ctx.taskId && ctx.sessionId) {
		const activeOwner = sessionHoldsWriteLease(ctx.workspaceRoot, ctx.taskId, ctx.sessionId);
		if (activeOwner || ownershipDecision?.renewalRequired) {
			try {
				refreshLease(ctx.workspaceRoot, ctx.taskId, {
					sessionId: ctx.sessionId,
					allowExpiredOwn: Boolean(ownershipDecision?.renewalRequired),
				});
			} catch (error) {
				return {
					deny: true,
					reason: withCliHint(`Heli-Harness could not establish current write authority before execution: ${error.message}`),
					code: error.code || "LEASE_REFRESH_FAILED",
					ctx,
					coverage: shellMutation ? "shell-mutation-best-effort" : "structured-write",
				};
			}
		}
	}

	// Root-cause/reroute and structured expensive-action gates run before YOLO.
	// YOLO may reduce legacy workflow friction, but it must not make stale
	// diagnosis or unjustified costly retries silently executable.
	const diagnosis = ctx.taskId ? readDiagnosis(ctx.workspaceRoot, ctx.taskId) : null;
	const diagnosisGate = evaluateDiagnosisWriteGate(diagnosis, {
		riskTier: taskRiskTier(ctx),
		isWrite: isWrite && !taskStateOnly,
		action: structuredHeliAction(toolInput),
		policy: readActionPolicy(ctx.workspaceRoot || cwd),
	});
	if (!diagnosisGate.allowed) {
		return {
			deny: true,
			reason: withCliHint(diagnosisGate.reason || `Heli-Harness diagnosis gate: ${diagnosisGate.code}`),
			code: diagnosisGate.code,
			ctx,
		};
	}

	const scope = {
		workspaceRoot: ctx.workspaceRoot || cwd,
		cwd,
		taskId: ctx.taskId,
		sessionId: ctx.sessionId,
		env,
		legacyMode: ctx.legacyMode,
	};
	const yolo = resolveYolo(scope);
	if (yolo.active) {
		return { deny: false, yolo: true, yoloSource: yolo.source, ctx };
	}

	// A Heli workspace whose rules file is missing or unreadable cannot evaluate
	// T5 approvals: deny shell commands instead of silently skipping them.
	if (
		commandPolicy &&
		ctx.workspaceRoot &&
		isShellTool(name) &&
		(commandPolicy.status === "missing" || commandPolicy.status === "malformed")
	) {
		return {
			deny: true,
			code: "COMMAND_RULES_UNAVAILABLE",
			reason: `Heli-Harness cannot evaluate shell commands: the safety rules file ${commandPolicy.rulesPath} is ${commandPolicy.status}. Built-in hard-deny rules still apply, but approval rules cannot be checked, so shell commands are denied until the file is restored (restore it from version control, or run \`heli update\` in an embedded workspace; \`heli doctor\` helps diagnose). File edits are not affected.`,
			ctx,
		};
	}

	// Approval stage: collect EVERY required approval and look grants up
	// read-only. Grants are consumed only after the final decision is allow.
	let requirements = [];
	const resourceFlag = grantResourceFlag(ctx);
	// Where the call's remote git writes land (null when it makes none): their grants are for those repositories.
	const pushPlaces = commandPolicy?.gitPush ? remoteWritePlaces(commandPolicy, ctx, baseCwd, env) : null;
	if (commandPolicy?.gitPush && !allowGitPushScoped(scope)) {
		const remote = commandPolicy.remoteGitWrite || "git push";
		const blocked = remote === "git push" ? "git push" : `${remote} (a remote git write, like git push)`;
		for (const place of pushPlaces) {
			const pushes = resolvePushTargets(commandPolicy, { ...ctx, worktreeRoot: place.worktree, workspaceRoot: place.workspaceRoot });
			const where = pushPlaces.length > 1 || place.worktree !== defaultPlace(ctx).worktree ? ` to ${place.worktree}` : "";
			const unread = place.resolved ? "" : " Heli could not tell which repository it writes (a `cd` or `git -C` it cannot read, or a `-R` repository with no local clone), so it checked the folder the command runs in; name the folder literally (`git -C <path> push`) if that is not the repository.";
			requirements.push({
				action: "git.push",
				code: "REMOTE_PUSH_DENIED",
				// For a grant limited to some branches (an approved run's); an unlimited grant ignores it.
				target: { pushes },
				place,
				unmanaged: !place.workspaceRoot && place.resolved,
				reason:
					`Heli-Harness blocks ${blocked}${where} without scoped authority. Ask the user to run \`heli grant issue --action git.push --scope once${grantResourceFlag(ctx, place)}\` in their own terminal. Emergency/debug overrides remain HELI_ALLOW_GIT_PUSH or YOLO.${unread}`,
			});
		}
	}
	const namesEnvFile = (entry) => entry.normalized && namesSecretEnvFile(entry.normalized);
	let envWrite;
	if (mcp) {
		// A read of a `.env` file is not a write, and an MCP tool's input is server-defined: only a call that looks like a write
		// (a tool that writes, moves, copies or deletes, text to put in the file, or a path Heli already reads as a write) counts
		// for every path it names, and otherwise only the paths under a destination-like key (`destination`, `output`, `to` ...).
		const writes = isWrite || mcpToolWrites(name) || mcp.hasContentKey;
		const written = new Set(writes ? structuredPaths : mcp.paths.filter((path) => path.destination).map((path) => path.text));
		envWrite = [...written].some(namesSecretEnvFile) ||
			structuredEntries.some((entry) => written.has(entry.raw) && namesEnvFile(entry)) ||
			shellEntries.some(namesEnvFile);
	} else {
		envWrite = paths.some(namesSecretEnvFile) || [...structuredEntries, ...shellEntries].some(namesEnvFile);
	}
	if (envWrite && !allowEnvWriteScoped(scope)) {
		// Outside every Heli workspace: only when each `.env` file the call names is outside one too (by its resolved path).
		const envEntries = [...structuredEntries, ...shellEntries].filter(namesEnvFile);
		const envUnmanaged = !ctx.workspaceRoot && envEntries.length > 0 &&
			envEntries.every((entry) => !findWorkspaceRoot(dirname(entry.normalized)));
		requirements.push({
			action: "env.write",
			code: "ENV_WRITE_DENIED",
			unmanaged: envUnmanaged,
			reason:
				`Heli-Harness blocks .env-style writes without scoped authority. Ask the user to run \`heli grant issue --action env.write --scope once${resourceFlag}\` in their own terminal.`,
		});
	}
	for (const match of commandPolicy?.approvals || []) {
		requirements.push({
			action: `command.approval.${match.id}`,
			code: "TIER_APPROVAL_REQUIRED",
			ruleId: match.id,
			// Outside every Heli workspace only the built-in approvals apply (`git push --force`): unmanaged when the pushes are.
			unmanaged: !ctx.workspaceRoot && (pushPlaces ?? []).every((place) => !place.workspaceRoot && place.resolved),
			reason: approvalReason(match, { resourceFlag }),
		});
	}
	// Outside every Heli workspace there is no grant store to ask, so an approval there could never be given: it is advisory
	// (a notice) unless the user set HELI_UNMANAGED=enforce. T6 hard denies and Heli's self-protection above still apply.
	const enforceUnmanaged = String(env.HELI_UNMANAGED || "").trim().toLowerCase() === "enforce";
	const advisory = enforceUnmanaged ? [] : requirements.filter((requirement) => requirement.unmanaged);
	if (advisory.length) requirements = requirements.filter((requirement) => !requirement.unmanaged);
	// Planned as one set, so a grant that can pay for one approval is not counted for two.
	const planned = findScopedGrants(
		ctx,
		requirements.map((requirement) => requirement.action),
		env,
		requirements.map((requirement) => requirement.target ?? null),
		requirements.map((requirement) => requirement.place ?? defaultPlace(ctx)),
	);
	const missing = requirements.filter((_, index) => !planned[index]);
	if (missing.length) {
		return {
			deny: true,
			code: missing[0].code,
			...(missing[0].ruleId ? { ruleId: missing[0].ruleId, actionId: missing[0].action } : {}),
			missingApprovals: missing.map((requirement) => requirement.action),
			reason: missing.map((requirement) => requirement.reason).join("\n"),
			ctx,
		};
	}

	if (isWrite && !taskStateOnly) {
		const gateReason = readTaskGateForContext(ctx) || readPlanGateForContext(ctx);
		if (gateReason) return { deny: true, code: "TASK_GATE", reason: gateReason, ctx };
	}

	// Final decision is allow: consume one use of each approval now.
	const appliedGrants = [];
	for (const requirement of requirements) {
		const grant = consumeScopedGrant(ctx, requirement.action, env, requirement.target ?? null, requirement.place ?? defaultPlace(ctx));
		if (!grant) {
			return {
				deny: true,
				code: "GRANT_NO_LONGER_AVAILABLE",
				reason: `Heli-Harness could not use the approval for ${requirement.action}: it was used up, revoked or expired while this call was evaluated. Ask the user to issue a new grant.`,
				ctx,
			};
		}
		appliedGrants.push(grant);
	}

	// Meaningful taskless work in linked mode gets a durable workspace-scoped
	// continuation record only after governance has decided to allow it. This
	// is evidence for host switching, never writer authority and never a task.
	let continuation = null;
	if (isWrite && !taskStateOnly && ctx.workspaceRoot && ctx.sessionId && !ctx.taskId) {
		try {
			continuation = recordContinuationIntent(ctx, {
				paths: [
					...structuredPaths,
					...shellEntries.map((entry) => entry.normalized).filter(Boolean),
				],
				toolName: name,
				source: "pre_tool_allow",
				env,
			});
		} catch {
			// Continuation evidence is best-effort and must never weaken or block
			// an otherwise valid guarded operation.
		}
	}

	const advisoryNotice = advisory.length
		? `Heli-Harness: no Heli workspace here, so ${[...new Set(advisory.map((requirement) => requirement.action))].join(", ")} needs no Heli grant (advisory only; run \`heli link\` to govern this folder, or set HELI_UNMANAGED=enforce to keep asking).`
		: null;
	const notice = [ownershipDecision?.notice, advisoryNotice].filter(Boolean).join("\n");
	return {
		deny: false,
		ctx,
		...(notice ? { notice } : {}),
		...(advisory.length ? { advisory: advisory.map((requirement) => requirement.action) } : {}),
		...(ownershipDecision?.governance ? { governance: ownershipDecision.governance } : {}),
		...(ownershipDecision?.code ? { code: ownershipDecision.code } : {}),
		...(continuation ? { continuation } : {}),
		...(appliedGrants.length
			? {
					grants: appliedGrants.map((grant) => ({
						grantId: grant.grantId,
						action: grant.action,
						scope: grant.scope,
						resource: grant.resource,
						// true when this evaluation replayed an earlier consume of the
						// same tool call (issue #35 duplicate-hook idempotency).
						replayed: grant.replayed === true || undefined,
					})),
				}
			: {}),
	};
}

export { resolveExecutionContext };
