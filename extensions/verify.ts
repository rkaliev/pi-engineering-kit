/**
 * Verify gate: the model does not decide that work is done — the project's checks do.
 *
 * - `/verify` and the `run_verification` tool run the project's verification commands
 *   (`.pi/verify.json`, else the Commands section of AGENTS.md, else the ones the manifests imply).
 * - Files edited since the last green run make the workspace "unverified" (by `edit`/`write`, or by a shell call,
 *   found from a git working-tree fingerprint taken before and after it, lib/worktree.ts), owing the commands whose
 *   verify.json `paths` cover them (every command without an entry, and every command for a path that isn't certain).
 * - When the agent stops with unverified edits, it gets one follow-up asking for evidence and its whole
 *   report (at most once per prompt, a user message or a PR watcher wake, so it can never loop, and with a UI
 *   once per set of edits: edits already followed up get one notice to the user instead); with no commands at all
 *   the user gets one notice per session instead. The same follow-up carries the approval
 *   gate (an approved design or plan must be committed), the working-docs gate (implemented task
 *   files must be deleted) and the PR feedback gate (unanswered review items on a GitHub PR this prompt touched).
 * - Under `checks: "ci"` in a trusted `.pi/guard.json` (lib/modes.ts) edits get no follow-up: the guard asks for the
 *   fast checks before a push instead, and a PR this prompt pushed must have a watcher on its head (`watch_pr`) until
 *   CI (and, under `review: "server"`, the server review) report.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readProjectJson } from "./lib/config.ts";
import { approvalReminder, taskFileReminders, taskFileWarning } from "./lib/approvals.ts";
import { WORK_DOC_DIRS, workDocsReminder } from "./lib/workdocs.ts";
import { commandMatches, commandsUnder, owedCommands, resolveFastCommands, resolveIgnore, resolveVerifyCommands, resolveVerifyPaths, UNKNOWN_FILE, type VerifyConfig } from "./lib/commands.ts";
import { canonical } from "./lib/repos.ts";
import { guardScope } from "./lib/scope.ts";
import { checkFeedback, feedbackConfig, MAX_CHECKED } from "./lib/pr-feedback.ts";
import { gitlabUnwatched, mrWatchedAfter } from "./lib/ci.ts";
import { type Modes, resolveModes } from "./lib/modes.ts";
import { modesKey, readWatchRecord, watchSettled } from "./lib/pr-watch.ts";
import { touchedPrs } from "./lib/reviews.ts";
import { verifyState } from "./lib/verify-state.ts";
import { callChangesSplit, commitTree, contentKey, ignoredPath, keyCovers, keyCoversAll, trackedChanges, ignoreFilter, treeFingerprint, verificationOnly, type Tree } from "./lib/worktree.ts";

const TAIL_CHARS = 4000;
const DEFAULT_TIMEOUT_SEC = 600;
const MAX_LISTED = 5;
const MAX_PENDING = 8;
/** The task-file reminders stop visiting workspace repositories after this long. */
const TASK_FILE_BUDGET_MS = 3000;

interface CheckResult {
	command: string;
	code: number;
	killed: boolean;
	/** pi stopped the check because its output passed pi's cap (pi 1.5 and later; older pi has no field). */
	truncated: boolean;
	tail: string;
}

/** The PR feedback gate's time for collecting facts at the end of a turn. */
const PR_FEEDBACK_BUDGET_MS = 6000;
const PR_STATE_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "pr-state.ts");

/** `watchRoot`: where the PR watcher keeps its watch records (tests pass their own; lib/pr-watch.ts). */
export default function verifyExtension(pi: ExtensionAPI, options: { watchRoot?: string } = {}) {
	let unverified = false;
	let greenSinceEdit = new Set<string>();
	let remindedThisPrompt = false;
	let approvalRemindedThisPrompt = false;
	let workDocsRemindedThisPrompt = false;
	/** The last fingerprint of the project's git working tree; absent until the first one (and outside git). */
	let tree: Tree | undefined;
	/** The fingerprint taken before each running shell call, by tool call id. */
	let pending = new Map<string, Tree>();
	/** git timed out or listed too many files once: the command text decides for the rest of the session. */
	let gitOff = false;
	/** Workspace parts over the entry limit or out of their share twice running: not fingerprinted again this session. */
	let slowParts = new Set<string>();
	let skippedNoted: string | undefined;
	/** Project-relative paths changed since the last green run, newest last. */
	let edited: string[] = [];
	/** The user was already told this session that there are no verification commands. */
	let notified = false;
	/** The user was already told this session what is wrong with verify.json `paths`. */
	let pathsNoted = false;
	/** Counted edits so far; `judged` is the count an agent_end last judged, `noted` the one the user was told about. */
	let editCount = 0;
	let judged = -1;
	let noted = -1;
	/** The verify gate's follow-up went out at the last agent_end: the next agent_end ends its turn. */
	let answering = false;
	/** Any follow-up went out at the last agent_end: the PR feedback gate skips the turn that answers it. */
	let followedUp = false;
	/** The PR branches this prompt's shell calls touched (lib/reviews.ts `touchedPrs`). */
	let prTouched: Array<{ dir: string; branch?: string }> = [];
	/** The hash of the open PR feedback items the agent was last sent back for, and the last PR note shown. */
	let prFeedbackSent: string | undefined;
	let prFeedbackNoted: string | undefined;
	/** The content key (lib/worktree.ts `contentKey`) of the tree the state last turned verified on; edits back to it are verified. */
	let verifiedKey: string | undefined;
	/** The content key with the fast commands (lib/modes.ts) of the tree they last all passed on in one call. */
	let fastKey: string | undefined;
	/** The PR heads without a watcher the agent was last sent back for, this prompt. */
	let prWatchAsked: string | undefined;
	/** The repositories whose pipeline this prompt watched (`glab ci status --live`) after its last push there. */
	let mrWatched: string[] = [];

	const setStatus = (ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setStatus("verify", unverified ? "verify: unverified edits" : undefined);
	};

	/**
	 * `commands` passed. Once every one of `all` is green the edits are verified, and when that turns the state verified,
	 * `keyTree` (the fingerprint this handler just took, absent when the call changed files itself) gives the content key.
	 */
	const markGreen = (commands: string[], all: string[], ctx: ExtensionContext, keyTree?: Tree) => {
		keyFast(commands, all, ctx, keyTree);
		for (const c of commands) greenSinceEdit.add(c);
		if (all.length > 0 && all.every((c) => greenSinceEdit.has(c))) {
			// Also when already verified (a new session starts so), if this call ran every check: it proves this content,
			// which a Yes carried across a rebase needs (`verifiedAt`).
			if (unverified || all.every((c) => commands.includes(c))) verifiedKey = keyTree && !gitOff ? contentKey(ctx.cwd, keyTree, all, { ignore: resolveIgnore(ctx.cwd) }) : undefined;
			unverified = verifyState.unverified = false;
			edited = [];
		}
		setStatus(ctx);
	};

	/** When `passed` covers every fast command, `keyTree`'s content key with them is the fast tier's (checks: "ci"). */
	const keyFast = (passed: string[], all: string[], ctx: ExtensionContext, keyTree?: Tree) => {
		// Only checks: ci reads the fast key: elsewhere it would be a second hash of the same tree on every green run. A
		// verify.json that lists `fast` keys it too, for a guard judging by another folder's modes (a subagent's checkout).
		if (sessionModes(ctx).checks !== "ci" && readProjectJson<VerifyConfig>(ctx.cwd, "verify").fast === undefined) return;
		const { fast } = resolveFastCommands(ctx.cwd, all);
		if (fast.length === 0 || !fast.every((c) => passed.includes(c)) || !keyTree || gitOff) return;
		fastKey = contentKey(ctx.cwd, keyTree, fast, { ignore: resolveIgnore(ctx.cwd) });
	};

	/**
	 * Unverified edits that brought the tree back to content the checks already passed on (a restored file, a pull of a
	 * squash-merged branch verified before) are verified: the content key of `fresh`, or of a fingerprint taken now,
	 * equals the stored one. Returns that fingerprint when it credited them.
	 */
	const creditByContent = (ctx: ExtensionContext, fresh?: Tree): Tree | undefined => {
		if (!unverified || verifiedKey === undefined || gitOff) return undefined;
		const { commands, error } = resolveVerifyCommands(ctx.cwd);
		if (error || commands.length === 0) return undefined;
		const now = fresh ?? treeFingerprint(ctx.cwd, resolveIgnore(ctx.cwd), {}, { skip: [...slowParts], previous: tree });
		// A fingerprint taken here (the guard, before `track` sees the call) gets the same left-listing check `track` makes.
		if (!fresh && now && tree) {
			const left = Object.keys(tree.files).filter((p) => !Object.hasOwn(now.files, p));
			if (left.length > 0 && !keyCoversAll(ctx.cwd, now, left, undefined, true)) {
				verifiedKey = fastKey = undefined;
				return undefined;
			}
		}
		if (!now || contentKey(ctx.cwd, now, commands, { ignore: resolveIgnore(ctx.cwd) }) !== verifiedKey) return undefined;
		for (const c of commands) greenSinceEdit.add(c);
		unverified = verifyState.unverified = false;
		edited = [];
		setStatus(ctx);
		return now;
	};
	verifyState.creditByContent = (ctx) => creditByContent(ctx);
	/** Whether `key` is the content key of commit `sha` (in `where`'s repository) with `commands`; else `run`, or `cannot`. */
	const contentAt = (ctx: ExtensionContext, where: string, sha: string, commands: string[], key: string | undefined, run: string): true | string | { cannot: string } => {
		if (gitOff) return { cannot: "the working tree isn't fingerprinted in this session" };
		if (key === undefined) return run;
		const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: where, encoding: "utf8", timeout: 5000 });
		const repo = top.status === 0 ? relative(canonical(ctx.cwd), canonical(top.stdout.trim())) : undefined;
		const now = treeFingerprint(ctx.cwd, resolveIgnore(ctx.cwd), {}, { skip: [...slowParts], previous: tree });
		const commit = repo === undefined || repo.startsWith("..") ? undefined : commitTree(now, repo, sha);
		if (commit === undefined) return { cannot: "the commit's repository isn't fingerprinted in this session" };
		return contentKey(ctx.cwd, commit, commands, { ignore: resolveIgnore(ctx.cwd) }) === key ? true : run;
	};
	verifyState.verifiedAt = (ctx, where, sha) => {
		const { commands, error } = resolveVerifyCommands(ctx.cwd);
		if (error || commands.length === 0) return { cannot: "no verification commands can be read here" };
		return contentAt(ctx, where, sha, commands, verifiedKey, "the checks pass on it: run the run_verification tool");
	};
	verifyState.sentAt = (ctx, where, sha, ci) => {
		const { commands, error } = resolveVerifyCommands(ctx.cwd);
		if (error) return { cannot: `the verification commands can't be read (${error})` };
		if (commands.length === 0) return true;
		if (!ci) return contentAt(ctx, where, sha, commands, verifiedKey, "the checks pass on it");
		return contentAt(ctx, where, sha, resolveFastCommands(ctx.cwd, commands).fast, fastKey, "the fast checks pass on it");
	};
	verifyState.owed = (commands) => (unverified ? commands.filter((c) => !greenSinceEdit.has(c)) : []);


	/**
	 * Counts edited `paths`: each owes the commands whose verify.json `paths` cover it (every command without an entry),
	 * and those leave the green ones. Paths no command covers change nothing; without commands every edit counts.
	 */
	const markEdited = (certain: string[], ctx: ExtensionContext, guesses: string[] = [], passed: string[] = []) => {
		// A folder label (a submodule git lists by its path) stands for any file in it.
		const exact = certain.filter((p) => !isFolder(join(ctx.cwd, p)));
		const guessed = [...new Set([...guesses, ...certain.filter((p) => !exact.includes(p))])];
		const { commands } = resolveVerifyCommands(ctx.cwd);
		const { scopes } = resolveVerifyPaths(ctx.cwd, commands);
		// `passed` ran in the call that made these changes: they aren't owed again for them. A guessed path (read from a
		// command's text, or an edit that isn't the file itself) may be any file: it owes every command.
		const owing = commands.filter((c) => !passed.includes(c));
		// A label that is gone (a deleted file or submodule) may have been a folder: it also owes the commands with a glob that can match a path inside it.
		const owedBy = (paths: string[]) => {
			const gone = paths.flatMap((p) => (existsSync(join(ctx.cwd, p)) ? [] : commandsUnder(p, owing, scopes)));
			const owed = new Set([...owedCommands(paths, owing, scopes), ...gone]);
			return owing.filter((c) => owed.has(c));
		};
		const counted = commands.length === 0 ? [...exact, ...guessed] : [...exact.filter((p) => owedBy([p]).length > 0), ...(owing.length > 0 ? guessed : [])];
		if (counted.length === 0) return;
		const owed = guessed.length > 0 ? owing : owedBy(counted);
		// Before the first counted edit, or after a green run, every command stands green.
		greenSinceEdit = new Set((unverified ? [...greenSinceEdit] : commands).filter((c) => !owed.includes(c)));
		unverified = verifyState.unverified = true;
		editCount++;
		const listed = [...new Set(counted)];
		edited = [...edited.filter((e) => !listed.includes(e)), ...listed].slice(-MAX_LISTED);
		setStatus(ctx);
	};

	/**
	 * Compares the working tree with the last fingerprint and counts what changed, then keeps the new one. With
	 * `callId` alone (a shell call starting) it also keeps the tree for that call; with `after` (its result) it compares
	 * with the tree taken before the call and counts it unless `exempt`, and outside git, without a fingerprint or once
	 * git has failed, reads the files the command writes from its text, as it does inside a workspace part the
	 * fingerprint is blind to (`callChanges`). A change between calls (the user's editor, a
	 * background process) counts only in a process with a UI: one without is usually a subagent's own process, and
	 * its siblings' writes aren't its own.
	 */
	const track = (ctx: ExtensionContext, callId?: string, after?: { command: string; exempt: boolean; powershell?: boolean }): { marked: string[]; own: { exact: string[]; guessed: string[] }; fresh: Tree | undefined } => {
		const cwd = ctx.cwd;
		const ignore = resolveIgnore(cwd);
		const why: { slow?: boolean; slowParts?: string[] } = {};
		const now = gitOff ? undefined : treeFingerprint(cwd, ignore, why, { skip: [...slowParts], previous: tree });
		if (why.slow) gitOff = true;
		for (const part of why.slowParts ?? []) slowParts.add(part);
		verifyState.slowParts = [...slowParts];
		// A call's own snapshot (by id; `run_verification` takes the last tree just before it runs).
		const own = after ? (callId !== undefined ? pending.get(callId) : tree) : undefined;
		const before = own ?? tree;
		const ignored = ignoreFilter(cwd, ignore);
		const { exact, guessed, paths } = trackedChanges(callChangesSplit(before, now, cwd, after && { command: after.command, cwd, powershell: after.powershell }), ignored);
		// Only a call compared with its own snapshot can claim the changes as a verification run's own.
		const exempted = !!(after?.exempt && own);
		const counts = after ? !exempted : ctx.hasUI;
		const marked = paths.length > 0 && counts ? paths : [];
		if (marked.length > 0) markEdited(exact, ctx, guessed);
		// A file that left git's listing was committed (a clean tracked file the key reads, or a deletion git no longer knows)
		// or hidden (assume-unchanged, skip-worktree, an exclude, also deleted unseen): a hidden one may hold edits the key no
		// longer sees.
		if (verifiedKey !== undefined && before !== undefined) {
			const left = now === undefined ? undefined : Object.keys(before.files).filter((p) => !Object.hasOwn(now.files, p));
			if (left === undefined || (left.length > 0 && !keyCoversAll(cwd, now!, left, undefined, true))) verifiedKey = fastKey = undefined;
		}
		if (callId !== undefined) {
			pending.delete(callId);
			if (!after && now) pending.set(callId, now);
			while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value!);
		}
		if (now) tree = now;
		return { marked, own: exempted ? { exact, guessed } : { exact: [], guessed: [] }, fresh: now };
	};

	async function runChecks(ctx: ExtensionContext, signal?: AbortSignal, only: string[] = []): Promise<{ report: string; ok: boolean; results: CheckResult[] }> {
		const resolved = resolveVerifyCommands(ctx.cwd);
		const unknown = only.filter((c) => !resolved.commands.includes(c));
		if (resolved.commands.length > 0 && unknown.length > 0) {
			const report = unknown.map((c) => `--only ${JSON.stringify(c)} is not one of the verification commands (${resolved.source}).`).join("\n");
			return { ok: false, results: [], report };
		}
		// A subset keeps the configured order: the cheap checks the project puts first still go first.
		const commands = only.length > 0 ? resolved.commands.filter((c) => only.includes(c)) : resolved.commands;
		if (resolved.commands.length === 0) {
			const why = resolved.error ?? "No verification commands found.";
			return {
				ok: false,
				results: [],
				report: `${why} Add them to .pi/verify.json ({"commands": ["npm test"]}) or to a "## Commands" section in AGENTS.md.`,
			};
		}
		// Changes made before the run are counted first; only the run's own changes are its own.
		track(ctx);
		const timeoutSec = readProjectJson<VerifyConfig>(ctx.cwd, "verify").timeoutSec ?? DEFAULT_TIMEOUT_SEC;
		const results: CheckResult[] = [];
		for (const command of commands) {
			const [shell, args] = process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", command]] : ["sh", ["-c", command]];
			const r = await pi.exec(shell as string, args as string[], { cwd: ctx.cwd, timeout: timeoutSec * 1000, signal });
			const output = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`.trim();
			results.push({ command, code: r.code, killed: r.killed, truncated: r.truncated === true, tail: output.slice(-TAIL_CHARS) });
			if (r.code !== 0) break; // later checks rarely matter while an earlier one fails
		}
		const ok = results.length === commands.length && results.every((r) => r.code === 0);
		// The checks' own changes (a formatter, `lint --fix`) don't count against them, only against the checks that didn't run.
		const { own, fresh } = track(ctx, undefined, { command: "", exempt: true });
		// A check's own changes (a formatter) still owe the checks before them: the tree after them is no verified content.
		const changedItself = own.exact.length + own.guessed.length > 0;
		if (ok) markGreen(commands, resolved.commands, ctx, changedItself ? undefined : fresh);
		else if (unverified) {
			// The check that failed and the ones it skipped don't stand green any more, like a failed plain command.
			for (const c of commands.slice(results.length - 1)) greenSinceEdit.delete(c);
			setStatus(ctx);
		}
		if (own.exact.length + own.guessed.length > 0) markEdited(own.exact, ctx, own.guessed, ok ? commands : []);

		const lines = results.map((r) => `${r.code === 0 ? "PASS" : r.truncated ? "OUTPUT LIMIT" : r.killed ? "TIMEOUT" : "FAIL"}  ${r.command}  (exit ${r.code})`);
		const skipped = commands.slice(results.length).map((c) => `SKIP  ${c}  (earlier check failed)`);
		const failed = results.find((r) => r.code !== 0);
		const report = [
			// A subset names itself, so a report quoting the header doesn't claim checks that didn't run.
			commands.length < resolved.commands.length
				? `Verification (${resolved.source}, only: ${commands.length} of ${resolved.commands.length}): ${ok ? "selected checks passed" : "FAILED"}`
				: `Verification (${resolved.source}): ${ok ? "all checks passed" : "FAILED"}`,
			...lines,
			...skipped,
			...(failed ? ["", `Output tail of \`${failed.command}\`:`, failed.tail] : []),
			...resolveVerifyPaths(ctx.cwd, resolved.commands).problems.map((p) => `Note: ${p} (a command a broken entry names checks every file).`),
		].join("\n");
		return { ok, results, report };
	}

	pi.on("session_start", async (_event, ctx) => {
		unverified = verifyState.unverified = false;
		greenSinceEdit = new Set();
		verifiedKey = fastKey = undefined;
		remindedThisPrompt = false;
		approvalRemindedThisPrompt = false;
		workDocsRemindedThisPrompt = false;
		edited = [];
		notified = false;
		pathsNoted = false;
		editCount = 0;
		judged = noted = -1;
		answering = false;
		skippedNoted = undefined;
		pending = new Map();
		// The baseline the verify gate compares shell commands against.
		const why: { slow?: boolean; slowParts?: string[] } = {};
		tree = treeFingerprint(ctx.cwd, resolveIgnore(ctx.cwd), why);
		gitOff = why.slow === true;
		slowParts = new Set(why.slowParts ?? []);
		verifyState.slowParts = [...slowParts];
		setStatus(ctx);
	});

	/** What holds per prompt starts over. */
	const newPrompt = () => {
		answering = false;
		remindedThisPrompt = false;
		approvalRemindedThisPrompt = false;
		workDocsRemindedThisPrompt = false;
		prTouched = [];
		prWatchAsked = undefined;
		mrWatched = [];
		// A follow-up whose turn never ran (an aborted run) must not skip this prompt's check.
		followedUp = false;
	};

	pi.on("input", async (event) => {
		if (event.source !== "extension") newPrompt();
		return { action: "continue" as const };
	});

	// The PR watcher's event starts a run of its own without an input event (extensions/pr-watch.ts): it is a new
	// prompt, so the edits it leads to get their own follow-up.
	pi.on("before_agent_start", async (event) => {
		if (event.messageType === "custom" && (event.message as { customType?: string } | undefined)?.customType === "pr-watch") newPrompt();
	});
	// One that arrives while a run is going is delivered into that run instead (a queued follow-up): same rule. For
	// a run the event starts, this second reset changes nothing.
	pi.on("message_start", async (event) => {
		const message = event.message as { role?: string; customType?: string };
		if (message.role === "custom" && message.customType === "pr-watch") newPrompt();
	});

	// The working tree before a shell call, so its result can name what that call changed.
	pi.on("tool_call", async (event, ctx) => {
		// A worker subagent writes from its own process: its changes are its call's, like a shell call's.
		if (["bash", "powershell", "subagent"].includes(event.toolName)) track(ctx, String(event.toolCallId ?? ""));
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
			const path = String(event.input.path ?? "");
			if (!countsAsEdit(path, ctx.cwd)) return undefined;
			const abs = resolve(ctx.cwd, path);
			const label = path ? relative(ctx.cwd, abs).replaceAll("\\", "/") : UNKNOWN_FILE;
			// Only a path that is the file itself may narrow the commands owed (verify.json `paths`): pi's own reading of the
			// path (`@`, `~`), a symlink or another letter case owes them all.
			// pi strips a leading `@` and expands `~` before it writes, so such a raw path never names the file it looks like.
			const certain = !!path && !/^[@~]/.test(path) && isFileAt(ctx.cwd, abs, label);
			if (certain) markEdited([label], ctx);
			else markEdited([], ctx, [label]);
			// The edit is counted; the next comparison starts after it.
			const { fresh } = track(ctx);
			// An edit the content key can't read (a gitignored file, one through a symlink, skip-worktree) could be undone
			// unseen: content counts as verified again only after the next green run.
			if (!(certain && fresh && keyCovers(ctx.cwd, fresh, label))) verifiedKey = fastKey = undefined;
			return undefined;
		}
		if (event.toolName === "subagent") {
			track(ctx, String(event.toolCallId ?? ""), { command: "", exempt: false });
			return undefined;
		}
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const shell = String(event.input.command ?? "");
			if (!event.isError) {
				// The gate checks at most MAX_CHECKED branches; later ones in the prompt aren't kept.
				const touched = touchedPrs(shell, ctx.cwd);
				mrWatched = mrWatchedAfter(shell, ctx.cwd, touched, mrWatched) ?? mrWatched;
				for (const t of touched) {
					if (prTouched.length < MAX_CHECKED && !prTouched.some((k) => k.dir === t.dir && k.branch === t.branch)) prTouched.push(t);
				}
			}
			const { commands } = resolveVerifyCommands(ctx.cwd);
			const ran = commands.filter((c) => commandMatches(shell, c));
			// Files this command changed, whatever wrote them (a failed command may have written too). Only a check that
			// passed and did nothing else keeps its own changes off the count.
			const { marked, own, fresh } = track(ctx, String(event.toolCallId ?? ""), { command: shell, exempt: !event.isError && verificationOnly(shell, commands), powershell: event.toolName === "powershell" });
			// A call that changed files proves nothing about them, whatever checks it also ran.
			if (marked.length > 0) return undefined;
			if (unverified && ran.length > 0) {
				if (event.isError) for (const c of ran) greenSinceEdit.delete(c);
				else markGreen(ran, commands, ctx, own.exact.length + own.guessed.length > 0 ? undefined : fresh);
			} else if (ran.length > 0 && !event.isError) keyFast(ran, commands, ctx, own.exact.length + own.guessed.length > 0 ? undefined : fresh);
			// A check's own changes (a formatter, `lint --fix`) are off the count for the checks that ran, not for the others.
			if (own.exact.length + own.guessed.length > 0) markEdited(own.exact, ctx, own.guessed, ran);
		}
		return undefined;
	});

	pi.on("agent_end", async (_event, ctx) => {
		const parts: string[] = [];
		const afterFollowUp = followedUp;
		// A change no command reported (the user's editor, a background process) is found here.
		creditByContent(ctx, track(ctx).fresh);
		// A follow-up goes out once per set of edits: edits an earlier agent_end judged (the agent ran no check, or
		// reported a failing one) are told to the user once instead of following up every later prompt (Claude Code
		// transcripts 2026-10..11: 40% of firings repeated the previous one's file list). The agent_end after the verify
		// gate's own follow-up judges the edits made while answering it. Without a UI no one sees a notice, so edits keep
		// getting the follow-up once per prompt (a user message or a PR watcher wake), as before.
		const followed = parts.length;
		// Under checks: ci the guard asks for the fast checks before a push instead; CI runs the rest.
		const owing = unverified && sessionModes(ctx).checks !== "ci";
		if (owing && answering) judged = editCount;
		else if (owing && ctx.hasUI && judged === editCount) {
			const { commands, error } = resolveVerifyCommands(ctx.cwd);
			if (commands.length > 0 && !error && noted !== editCount) {
				noted = editCount;
				const files = edited.length > 0 ? `: ${edited.join(", ")}` : "";
				if (ctx.hasUI) ctx.ui.notify(`Verify gate: earlier edits are still unverified${files}. Ask for the checks to be run when you want them verified.`, "warning");
			} else if ((commands.length === 0 || error) && !notified) {
				notified = true;
				if (ctx.hasUI) ctx.ui.notify(error ? `Verify gate: edits weren't checked because the verification commands can't be read: ${error}` : 'Verify gate: no verification commands found, so edits in this session weren\'t checked. Run /kit-init or add .pi/verify.json ({"commands": ["npm test"]}).', "warning");
			}
		} else if (owing && !remindedThisPrompt) {
			judged = editCount;
			const { commands, error } = resolveVerifyCommands(ctx.cwd);
			if (error) {
				remindedThisPrompt = true;
				parts.push(
					`Verify gate: files changed since the last passing verification, and the verification commands can't be read: ${error} Fix .pi/verify.json, run the checks and read the output. Your next message is the last one the user reads: make it the complete final report (what changed, what the user must do next, the checks you ran and their results), not only the verification.`,
				);
			} else if (commands.length > 0) {
				remindedThisPrompt = true;
				const changed = edited.length > 0 ? ` Changed since the last green run: ${edited.join(", ")}.` : "";
				// verify.json `paths` can leave some commands green: name only the owed ones.
				const owed = commands.filter((c) => !greenSinceEdit.has(c));
				const subset = owed.length > 0 && owed.length < commands.length;
				const how = subset
					? `Run the run_verification tool with only: ${JSON.stringify(owed)} (or: ${owed.map((c) => `\`${c}\``).join(", ")}) and read the output.`
					: `Run the run_verification tool (or: ${commands.map((c) => `\`${c}\``).join(", ")}) and read the output.`;
				parts.push(
					`Verify gate: files changed since the last passing verification.${changed} ${how} Report only checks that actually ran in this session; if a check fails, fix the cause or say it is failing. Your next message is the last one the user reads: make it the complete final report (what changed, what the user must do next, the checks you ran and their results), not only the verification.`,
				);
			} else if (!notified) {
				// Nothing to run, so a follow-up would only repeat the agent's report: tell the user once instead.
				notified = true;
				if (ctx.hasUI) ctx.ui.notify('Verify gate: no verification commands found, so edits in this session weren\'t checked. Run /kit-init or add .pi/verify.json ({"commands": ["npm test"]}).', "warning");
			}
		}
		if (unverified && !pathsNoted && ctx.hasUI) {
			const { problems } = resolveVerifyPaths(ctx.cwd, resolveVerifyCommands(ctx.cwd).commands);
			if (problems.length > 0) {
				pathsNoted = true;
				ctx.ui.notify(`Verify gate: ${problems.join("; ")} in .pi/verify.json; a command a broken entry names checks every file.`, "warning");
			}
		}
		answering = parts.length > followed;
		const want = { approved: !approvalRemindedThisPrompt, finished: !workDocsRemindedThisPrompt };
		// A repository's own folders only from the config the session started with (lib/scope.ts).
		const dirs = workDocDirs(ctx) ?? WORK_DOC_DIRS;
		const scope = guardScope(ctx.cwd, (root) => ({ workDocs: workDocDirs(ctx, root) }), ".pi/guard.json", verifyState.guardBaseline ?? {});
		const dirsFor = (root: string) => (root === ctx.cwd ? dirs : (scope.repos.get(root)?.workDocs ?? dirs));
		const due = taskFileReminders(ctx.cwd, dirsFor, Date.now() + TASK_FILE_BUDGET_MS, want, [...slowParts]);
		if (due.approved.length > 0) {
			approvalRemindedThisPrompt = true;
			parts.push(approvalReminder(due.approved, due.onBase, due.workspace));
		}
		if (due.finished.length > 0) {
			workDocsRemindedThisPrompt = true;
			parts.push(workDocsReminder(due.finished));
		}
		// Named once per set of skipped repositories, not after every run.
		const skipped = taskFileWarning(due.skipped);
		if (skipped && skipped !== skippedNoted && ctx.hasUI) ctx.ui.notify(skipped, "warning");
		skippedNoted = skipped;
		// Last, after the cheap gates. The turn that answers a follow-up checks nothing, so a follow-up can't loop.
		if (!afterFollowUp && prTouched.length > 0) {
			const pr = prFeedbackGate(ctx);
			if (pr) parts.push(pr);
		}
		followedUp = parts.length > 0;
		if (parts.length === 0) return;
		pi.sendMessage({ customType: "verify-gate", display: true, content: parts.join("\n\n") }, { triggerTurn: true, deliverAs: "followUp" });
	});

	/**
	 * The PR feedback gate: the send-back for open review items on the PR branches this prompt touched, once per new
	 * set; the same set again, or facts it can't collect, are a note. A repository not on GitHub, or a branch without
	 * an open PR, is silent. `prFeedback` in `.pi/guard.json` counts only in a trusted project.
	 */
	const prFeedbackGate = (ctx: ExtensionContext): string | undefined => {
		const trusted = ctx.isProjectTrusted();
		const config = feedbackConfig(trusted ? readProjectJson<{ prFeedback: unknown }>(ctx.cwd, "guard").prFeedback : undefined);
		const modes = sessionModes(ctx);
		// checks: ci or review: server: the agent waits for CI and the review before it calls the work done.
		const mustWatch = modes.checks === "ci" || modes.review === "server";
		if (!config.enabled && !mustWatch) return undefined;
		// Untrusted, the recheck skips the project's ignore rules too, so it lists what the gate counted.
		const recheck = (t: { dir: string; branch: string }) => `node "${PR_STATE_SCRIPT}" --repo "${t.dir}" --branch "${t.branch}"${trusted ? "" : " --no-config"}`;
		const found = checkFeedback(prTouched, { deadline: Date.now() + PR_FEEDBACK_BUDGET_MS, config, recheck });
		const notes = config.enabled ? [...found.errors, ...found.partial] : [];
		const reasons: string[] = [];
		if (config.enabled && found.hash !== undefined && found.hash !== prFeedbackSent) {
			prFeedbackSent = found.hash;
			reasons.push(found.reason!);
		} else if (config.enabled && found.hash !== undefined) notes.push(...found.notReady);
		if (mustWatch) {
			// Without the feedback gate's notices, facts the watch requirement couldn't collect are still the user's to know.
			if (!config.enabled) notes.push(...found.errors.map((e) => `PR watch not checked: ${e}`));
			const unwatched = (found.prs ?? []).filter((p) => p.head !== null && !watchSettled(readWatchRecord(p.dir, p.pr, options.watchRoot), p.head, alive, Date.now(), modesKey(modes)));
			// A GitLab repository with a `.gitlab-ci.yml`: the prompt's pushes there (not to the base) need `glab ci status --live` after them.
			const mrs = gitlabUnwatched(prTouched, mrWatched);
			const key = [...unwatched.map((p) => `${p.pr}@${p.head}`), ...mrs.map((m) => `mr:${m.dir}@${m.branch ?? ""}`)].sort().join(",");
			// Once per set of unwatched heads in a prompt: the same set again is a note for the user.
			if ((unwatched.length > 0 || mrs.length > 0) && key !== prWatchAsked) {
				prWatchAsked = key;
				if (unwatched.length > 0) {
					const until = `CI${modes.review === "server" ? " and the server review" : ""} report on the head`;
					const calls = unwatched.map((p) => `PR #${p.pr} (head ${p.head!.slice(0, 7)}): the watch_pr tool with repo: ${JSON.stringify(relative(ctx.cwd, p.dir) || ".")} and pr: ${p.pr}`).join("; ");
					reasons.push(`PR watch: these PRs must be followed until ${until}. ${calls}. Call it and end your turn; its event brings you back. Handle it as git-workflow ("After a push") says.`);
				}
				if (mrs.length > 0) {
					const where = mrs.map((m) => `${m.branch ?? "the branch"} in ${relative(ctx.cwd, m.dir) || "."}`).join(", ");
					reasons.push(`MR watch: the pipeline of ${where} must be followed until it reports. Run \`glab ci status --live\` in that repository (it waits until the pipeline ends) and report its result.`);
				}
			} else if (unwatched.length > 0 || mrs.length > 0) notes.push(`PR watch: ${[...unwatched.map((p) => `PR #${p.pr}`), ...mrs.map((m) => `${m.branch ?? "a branch"} in ${relative(ctx.cwd, m.dir) || "."}`)].join(", ")} has no watcher on its head.`);
		}
		const text = notes.join("\n");
		if (text && text !== prFeedbackNoted) {
			prFeedbackNoted = text;
			if (ctx.hasUI) for (const n of notes) ctx.ui.notify(/^(PR|MR) watch/.test(n) ? n : `PR feedback gate: ${n}`, "warning");
		}
		return reasons.length > 0 ? reasons.join("\n\n") : undefined;
	};

	pi.registerTool({
		name: "run_verification",
		label: "Run verification",
		// Alone, never beside another call in the same message: a call that moves the checkout while the checks run would
		// be keyed as checked content.
		executionMode: "sequential",
		description:
			"Run the project's verification commands (tests, typecheck, lint, build) from .pi/verify.json, AGENTS.md or the project's manifests and return pass/fail with the failing output tail.",
		promptSnippet: "run_verification: run the project's tests/typecheck/lint/build and get evidence",
		promptGuidelines: ["Run run_verification before claiming work is complete, fixed, or passing."],
		parameters: Type.Object({
			only: Type.Optional(Type.Array(Type.String(), { description: "Run only these verification commands, as the verify gate names them" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { report, ok, results } = await runChecks(ctx, signal, params.only ?? []);
			return { content: [{ type: "text", text: report }], details: { ok, results } };
		},
	});

	pi.registerCommand("verify", {
		description: "Run the project's verification commands and share the result with the agent",
		handler: async (_args, ctx) => {
			if (ctx.hasUI) ctx.ui.setWorkingMessage("Running verification…");
			const { report, ok } = await runChecks(ctx);
			if (ctx.hasUI) {
				ctx.ui.setWorkingMessage();
				ctx.ui.notify(ok ? "Verification passed" : "Verification failed", ok ? "info" : "error");
			}
			pi.sendMessage({ customType: "verify-result", display: true, content: report });
		},
	});
}

function isFolder(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** Whether `abs` names the file itself at `label`: it exists, and its real path (symlinks resolved, letter case as stored) is `label`. */
function isFileAt(cwd: string, abs: string, label: string): boolean {
	try {
		return relative(realpathSync.native(cwd), realpathSync.native(abs)).replaceAll("\\", "/") === label;
	} catch {
		return false;
	}
}

/**
 * Edits outside the project, and of files matching the verify.json `ignore` globs (docs by default; in a workspace also
 * by the path inside the repository), don't need a check run.
 */
function countsAsEdit(path: string, cwd: string): boolean {
	if (!path) return true;
	const rel = relative(cwd, resolve(cwd, path));
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
	return !ignoredPath(cwd, rel, resolveIgnore(cwd));
}

/** The gate modes of the session folder's `.pi/guard.json`; "local" in an untrusted project, as the guard reads them. */
function sessionModes(ctx: ExtensionContext): Modes {
	if (!ctx.isProjectTrusted()) return resolveModes({});
	return resolveModes(readProjectJson<Record<string, unknown>>(ctx.cwd, "guard"));
}

/** Whether process `pid` is running. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A root's own task-file folders: `workDocs` from its `.pi/guard.json` in a trusted project, else undefined. */
function workDocDirs(ctx: ExtensionContext, root = ctx.cwd): string[] | undefined {
	const raw = readProjectJson<{ workDocs: unknown }>(root, "guard").workDocs;
	if (!ctx.isProjectTrusted() || !Array.isArray(raw)) return undefined;
	return raw.filter((v): v is string => typeof v === "string");
}
