/**
 * Review gate: code reaches the base branch (a PR/MR, a merge into it or a push to it) only after
 * a reviewer passed exactly the commit being landed. Verdicts are recorded from the reviewer's own
 * report (never by the main agent), one file per reviewer run. Any change after the review (a new
 * commit, an amend, a rebase, a docs edit) is a different commit and needs a new review.
 *
 * A verdict covers the range its reviewer names (`Reviewed BASE:`..`Reviewed HEAD:`). A commit is covered
 * when that range reaches back to the remote base, directly or through earlier rounds whose own ranges do:
 * a repeat round reviews only the new commits, and the chain keeps the whole branch reviewed.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { apiWrite, commandName, foldPath, judgeReadings, otherReadings, withoutComments, splitSegments, tokenize, unwrapToken, type GuardDecision } from "./patterns.ts";
import { bare, blankQuoted, follow, heredocs, MOVES, moveSegments, parseMove, plainShell, quotedSubstitutions, reachable, safeRealpath, segmentFolders, segmentsOf, stripRedirects, Subshells, writes } from "./shell.ts";
import { canonical, projectRepos } from "./repos.ts";
import { allLandings, baseBranch, currentBranch, pushedToBase, type Landing } from "./workdocs.ts";

/** `Waived` is never a reviewer's word: only the user's waive-review command records it (see `waiveReview`). */
export type Verdict = "Yes" | "With fixes" | "No" | "Inconclusive" | "Waived";

/** One reviewer run's verdict on one commit. A run that failed counts as Inconclusive for the commit it reviewed. */
export interface ReviewRecord {
	sha: string;
	/** Where the reviewed range starts. Missing for a failed run and for records from before ranges were recorded. */
	base?: string;
	verdict: Verdict;
	/** Reviews from one user prompt combine (parallel reviewers); a later prompt replaces them. */
	promptId: string;
	at: number;
	/** The reviewer's report, so a repeat round reads the open findings from the store, not from the author. */
	report?: string;
}

/** What `recordVerdict` returns: the first record written, and why a verdict short of Yes missed a repository, if it did. */
export type RecordResult = ReviewRecord & { missed?: string };

/** The latest round of reviews of one commit: its reviewers' verdicts combined, and the ranges they covered. */
export interface ReviewRound {
	sha: string;
	verdict: Verdict;
	promptId: string;
	at: number;
	bases: string[];
}

export interface ReviewGateOptions {
	/** What happens when no passing review covers the commit: deny, or ask the human. */
	missing: "block" | "confirm";
	/** How the user turns the gate off, named in the reason. */
	waiver: string;
	/** The project's verification commands: they may run before a landing in the same command. */
	verify: string[];
	/** A checkout whose own config waives the gate (a workspace repository's `"reviewGate": false`): its landings pass. */
	waived?: (checkout: string) => boolean;
	/** In a workspace a landing must be placed (see `segmentFolders`) before a waiver counts. */
	workspace?: boolean;
	/** The command is PowerShell, which the guard can't place. */
	powershell?: boolean;
	/** In a workspace: the repository folder holding a folder, so a checkout nested in another repository is told apart. */
	repoOf?: (dir: string) => string | undefined;
	/** Whether the session's checks passed on content equal to `sha` (a clean tree there): a Yes carries over only then. */
	verifiedAt?: VerifiedAt;
	/** A new PR and a push to a PR branch need no Yes (`review: "server"`, or `checks: "ci"` where CI runs on the PR). */
	prWithoutYes?: boolean;
	/**
	 * `checks: "ci"`: a landing on the base also needs every check passed on the landed commit, since its Yes may rest on
	 * the fast checks alone and CI ran on the PR, not on this commit (user decision 2026-12-01).
	 */
	baseChecks?: VerifiedAt;
}

/**
 * `true` when the checks passed on exactly `sha`'s content; else what must happen first, as "<what must happen>" ("the
 * checks pass on it: run …"); or `{ cannot }` when nothing a run can do here would prove it (no checks, no fingerprint),
 * so the landing gets the ordinary review reason.
 */
export type VerifiedAt = (where: string, sha: string) => true | string | { cannot: string };

const WAIVED_REPORT = "Waived by the user with the waive-review command: no reviewer ran for this commit, and its landing asks the user.";
const RANK: Record<Verdict, number> = { Yes: 0, Waived: 0, "With fixes": 1, Inconclusive: 2, No: 3 };
// A verdict word followed by `/` or `|` is the unfilled template line, not a verdict.
const VERDICT = /Ready to merge[*_]*:[*_\s]*(Yes|No|With fixes|Inconclusive)\b(?![*_\s]*[/|])/gi;
const HEAD = /Reviewed HEAD[*_]*:[*_\s`]*([0-9a-f]{7,40})\b/gi;
const BASE = /Reviewed BASE[*_]*:[*_\s`]*([0-9a-f]{7,40})\b/gi;
/** Segments that may run before a landing in one command: they neither commit nor move a ref. */
const SAFE_COMMANDS = new Set(["cd", "pushd", "echo", "printf", "true", "sleep", "pwd"]);
const SAFE_GIT = new Set(["status", "diff", "log", "show", "rev-parse", "add", "fetch", "remote", "branch"]);
const READ_ONLY = new Set(["cat", "less", "head", "tail", "grep", "rg", "ls", "wc", "diff", "stat", "file", "jq"]);
/** Options of READ_ONLY commands that write a file: `file -C` compiles a magic file, `less -o` keeps a log. */
const WRITING = { file: /^(-[a-zA-Z]*C|--compile)/, less: /^(-[a-zA-Z]*[oO]|--log-file|--LOG-FILE)/ } as Record<string, RegExp>;
const READ_ONLY_GIT = new Set(["diff", "show", "log", "status", "blame"]);
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REPORT = 200_000;
/** The PRs/MRs the agent opened: `{ "<branch>": <ms> }`, next to the verdict records. */
const PRS_FILE = "prs.json";
/** PR/MR creations seen before their call finished: `{ "<tool call id>": { prs: [{ branch, dir }], at, last } }`. */
const PENDING_FILE = "prs-pending.json";
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Rounds a chain may pass through back to the remote base. */
const MAX_CHAIN = 20;
/** git calls one coverage check may spend, well inside the hook's 10 s timeout. */
const MAX_CHAIN_CALLS = 300;
const GIT_TIMEOUT_MS = 5000;

/** The range and verdict in a reviewer's report. Several reports (parallel reviewers) give the worst verdict. */
export function parseReview(text: string): { base: string; sha: string; verdict: Verdict } | undefined {
	const verdicts = [...text.matchAll(VERDICT)].map((m) => normalize(m[1]!));
	const shas = new Set([...text.matchAll(HEAD)].map((m) => m[1]!.toLowerCase()));
	const bases = new Set([...text.matchAll(BASE)].map((m) => m[1]!.toLowerCase()));
	if (verdicts.length === 0 || shas.size !== 1 || bases.size !== 1) return undefined;
	return { base: [...bases][0]!, sha: [...shas][0]!, verdict: worst(verdicts) };
}

/** The SHA a report names, even when its verdict line is missing: a failed run is charged to that commit. */
export function reviewedHead(text: string): string | undefined {
	const shas = new Set([...text.matchAll(HEAD)].map((m) => m[1]!.toLowerCase()));
	return shas.size === 1 ? [...shas][0] : undefined;
}

/**
 * Record one reviewer run's report. `run` identifies the run (agent id, tool call id), so parallel reviewers
 * never overwrite each other. Returns the record, or why none was written.
 */
export function recordReview(projectDir: string, text: string, ids: { promptId: string; run: string }, root?: string, deadline?: number): RecordResult | string {
	const parsed = parseReview(text);
	if (!parsed) return "the report needs one `Reviewed BASE: <sha>` line, one `Reviewed HEAD: <sha>` line and one `Ready to merge:` verdict";
	return recordVerdict(projectDir, parsed.sha, parsed.verdict, ids, root, { base: parsed.base, report: text, deadline });
}

/** Record a verdict for a commit directly: a reviewer run that failed counts as Inconclusive for the commit it reviewed. */
export function recordVerdict(projectDir: string, rev: string, verdict: Verdict, ids: { promptId: string; run: string }, root?: string, extra: { base?: string; report?: string; deadline?: number } = {}): RecordResult | string {
	const { found, complete } = lookup(projectDir, rev, extra.deadline);
	// A repository that gave no answer may have the commit: that is a miss, not a commit that doesn't exist.
	if (found.length === 0) return `Reviewed HEAD ${rev} ${complete ? "is not a commit" : "could not be searched in time"} in ${here(projectDir)}`;
	// A SHA the reviewer wrote names one commit: different commits under one abbreviation get no verdict at all.
	if (HEX.test(rev) && new Set(found.map((f) => f.sha)).size > 1) return `Reviewed HEAD ${rev} names different commits in different repositories; give the full SHA`;
	// Each repository that has the commit (clones of one history share it) gets the record, with BASE resolved there.
	const bases = found.map(({ dir }) => (extra.base === undefined ? undefined : (resolveCommit(dir, extra.base, timeoutBefore(extra.deadline)) ?? undefined)));
	if (extra.base !== undefined && bases.every((b) => b === undefined)) return `Reviewed BASE ${extra.base} is not a commit in ${here(projectDir)}`;
	// One store that can't be written doesn't keep the record from the others.
	let first: ReviewRecord | undefined;
	let failure: string | undefined;
	for (const [i, { dir: repo, sha }] of found.entries()) {
		const base = bases[i];
		// A Yes counts only with its range; a verdict short of Yes holds a landing back without one (a shallow clone).
		if (extra.base !== undefined && !base && passes(verdict)) continue;
		const record: ReviewRecord = { sha, base, verdict, promptId: ids.promptId, at: Date.now(), report: extra.report?.slice(0, MAX_REPORT) };
		const dir = repoStore(repo, root, extra.deadline);
		// The folder's own key is where nothing reads this repository's records: no answer is a miss.
		if (dir === undefined) {
			failure ??= `the store of ${repo} could not be resolved in time`;
			continue;
		}
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (!ownDir(dir)) {
				failure ??= `${dir} belongs to another user`;
				continue;
			}
			writeAtomic(join(dir, `${sha}.${safe(ids.promptId)}.${safe(ids.run)}.json`), JSON.stringify(record));
			prune(dir);
		} catch (err) {
			failure ??= `could not write ${dir}: ${(err as Error).message}`;
			continue;
		}
		first ??= record;
	}
	// A verdict that holds a landing back should reach every repository that has the commit, or a parallel Yes there
	// stands alone: the caller is told which way it missed, and the records written stay as they are.
	const missed = !passes(verdict) && (failure !== undefined || !complete) ? (failure ?? "a repository could not be searched in time") : undefined;
	if (first) return missed === undefined ? first : { ...first, missed };
	return failure ?? `Reviewed BASE ${extra.base} is not a commit in ${here(projectDir)}`;
}

/** What `waiveReview` did: the commits it waived (with their branch), and why it waived nothing or missed a repository. */
export interface WaiveResult {
	waived: Array<{ dir: string; sha: string; branch?: string }>;
	problems: string[];
}

/**
 * The user's waiver (the waive-review command, never a reviewer's report): `Waived` for the HEAD of the checkout at
 * `where` (a worktree too), or, from a folder of repositories, for each repository whose HEAD isn't on its remote base
 * yet. Its range starts at the merge-base, so it covers the whole branch; the review gate then asks the user before
 * that exact commit lands.
 */
export function waiveReview(projectDir: string, ids: { promptId: string; run: string }, root?: string, where = projectDir): WaiveResult {
	const top = git(where, ["rev-parse", "--show-toplevel"]);
	const { repos } = projectRepos(projectDir);
	const dirs = top !== undefined ? [top] : repos.map((r) => join(projectDir, r));
	const result: WaiveResult = { waived: [], problems: [] };
	for (const dir of dirs) {
		const sha = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		const base = baseBranch(dir);
		if (!sha || base === undefined) {
			if (top !== undefined) result.problems.push(`nothing to waive: ${!sha ? "HEAD names no commit" : "no base branch found"} in ${dir}`);
			continue;
		}
		const anchor = anchorRef(dir, "origin", base);
		// Already on the remote base: nothing would land, so there is nothing to waive.
		if (isAncestor(dir, sha, anchor)) {
			if (top !== undefined) result.problems.push(`nothing to waive: HEAD ${short(sha)} is not ahead of ${anchor.replace(/^refs\/(remotes|heads)\//, "")}`);
			continue;
		}
		const from = git(dir, ["merge-base", sha, anchor]);
		const recorded = from ? recordVerdict(projectDir, sha, "Waived", ids, root, { base: from, report: WAIVED_REPORT }) : `${short(sha)} shares no history with ${anchor}`;
		if (typeof recorded === "string") result.problems.push(recorded);
		else result.waived.push({ dir, sha, branch: currentBranch(dir) || undefined });
	}
	if (result.waived.length === 0 && result.problems.length === 0) result.problems.push("nothing to waive: no repository here has a HEAD ahead of its remote base branch");
	return result;
}

/**
 * Hold a commit back where a verdict short of Yes may have missed it: Inconclusive for `rev` (callers pass their own
 * run id, so the reviewer's record keeps its report). Only when `rev` is missing, names no commit here or couldn't be
 * searched for in time does it fall back to each repository's HEAD, so unrelated repositories keep their verdicts.
 * `failed` is the caller's own `recordVerdict` result for `rev`: a lookup that already failed isn't repeated. Every
 * lookup ends by `deadline`. Returns why it could not hold the commit back everywhere, if so.
 */
export function holdBack(projectDir: string, rev: string | undefined, ids: { promptId: string; run: string }, root?: string, deadline?: number, failed?: string): string | undefined {
	// A lookup keeps the reserve for the stores: with less than that and a lookup's minimum left, none can answer.
	const late = () => deadline !== undefined && deadline - Date.now() < MIN_LOOKUP_MS + STORE_RESERVE_MS;
	let unsearched: string | undefined;
	if (rev !== undefined) {
		let held: RecordResult | string | undefined = failed?.startsWith(`Reviewed HEAD ${rev} `) ? failed : undefined;
		if (held === undefined) {
			if (late()) return "no time was left to hold it back";
			held = recordVerdict(projectDir, rev, "Inconclusive", ids, root, { deadline });
		}
		if (typeof held !== "string") return held.missed;
		// A record that couldn't be written is a miss; only a SHA that names no single commit here falls back to HEAD.
		if (!held.startsWith(`Reviewed HEAD ${rev} `)) return held;
		// The commit may be in the repository that didn't answer: holding each HEAD back doesn't cover it there.
		if (held.includes("could not be searched in time")) unsearched = held;
	}
	if (late()) return [unsearched, "no time was left to hold each repository's HEAD back"].filter(Boolean).join("; ");
	const heads = recordVerdict(projectDir, "HEAD", "Inconclusive", ids, root, { deadline });
	const missed = typeof heads === "string" ? heads : heads.missed;
	return [unsearched, missed].filter(Boolean).join("; ") || undefined;
}

/** Below this much time left a lookup isn't started: it couldn't answer and would only delay the warning. */
const MIN_LOOKUP_MS = 300;

/** A git timeout that ends by `deadline`, at most the usual one. */
function timeoutBefore(deadline: number | undefined): number {
	return deadline === undefined ? GIT_TIMEOUT_MS : Math.max(1, Math.floor(Math.min(GIT_TIMEOUT_MS, deadline - Date.now())));
}

/** A reviewer's hex abbreviation (or full SHA), as opposed to a ref name such as `HEAD`. */
const HEX = /^[0-9a-f]{4,40}$/i;
/** How long resolving a commit across a workspace's repositories may take, inside the hook's 10 s. */
const LOOKUP_BUDGET_MS = 4000;
/** What a lookup with a deadline leaves of it for resolving the stores it writes to. */
const STORE_RESERVE_MS = 1000;

/**
 * The commit `rev` names in `dir`, `undefined` when git says there is none, `null` when git gave no answer (a timeout).
 * A hex `rev` must abbreviate it: a branch or tag that happens to be named so doesn't count.
 */
function resolveCommit(dir: string, rev: string, timeout = GIT_TIMEOUT_MS): string | undefined | null {
	const r = spawnSync("git", ["-c", "core.quotePath=false", "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd: dir, encoding: "utf8", timeout });
	if (r.status === null || r.error) return null;
	const sha = r.status === 0 ? r.stdout.trim() : "";
	return sha && (!HEX.test(rev) || sha.startsWith(rev.toLowerCase())) ? sha : undefined;
}

/**
 * The repositories where `rev` names a commit, with its SHA there: the project's own repository, or each repository
 * of a workspace (see `projectRepos`) that has it, as far as the lookup's time allows (a repository not reached
 * records nothing, so a landing from it is refused). Empty outside git and where no repository has it.
 */
export function commitRepos(projectDir: string, rev: string): Array<{ dir: string; sha: string }> {
	return lookup(projectDir, rev).found;
}

/** `commitRepos`, and whether every repository was searched within the time. */
function lookup(projectDir: string, rev: string, until?: number): { found: Array<{ dir: string; sha: string }>; complete: boolean } {
	const { kind, repos } = projectRepos(projectDir);
	const dirs = kind === "repo" ? [projectDir] : repos.map((r) => join(projectDir, r));
	// The time after the lookup is left for resolving and writing the stores of what it found.
	const deadline = Math.min(Date.now() + LOOKUP_BUDGET_MS, (until ?? Number.POSITIVE_INFINITY) - STORE_RESERVE_MS);
	let complete = true;
	// Each repository gets an equal share of the time left, so one slow repository can't starve the others.
	const found = dirs.flatMap((dir, i) => {
		const left = Math.floor((deadline - Date.now()) / (dirs.length - i));
		const sha = left > 0 ? resolveCommit(dir, rev, Math.min(GIT_TIMEOUT_MS, left)) : null;
		if (sha === null) complete = false;
		return sha ? [{ dir, sha }] : [];
	});
	return { found, complete };
}

/**
 * Where a landing's review records live: the project's store inside a repository; otherwise the store of the
 * repository the folder is a checkout of (keyed by its git common directory, so a worktree elsewhere or another
 * spelling of the path finds the same one); else the folder's own. Verdicts are read there only in a workspace, the
 * only place they are written to; PR branches, which only add landings to check, are read there whatever the folder is.
 */
function storeFor(projectDir: string, dir: string, records: "verdicts" | "prs"): string {
	const { kind } = projectRepos(projectDir);
	if (kind === "repo" || (records === "verdicts" && kind !== "workspace")) return projectDir;
	return git(dir, ["rev-parse", "--git-dir"]) !== undefined ? dir : projectDir;
}

/** Where a commit was looked for, for a message: this repository, or the workspace's repositories by name. */
function here(projectDir: string): string {
	const { kind, repos } = projectRepos(projectDir);
	return kind === "workspace" ? `any repository here (${repos.join(", ")})` : "this repository";
}

/** Every verdict record in the project's store, one per reviewer run. */
function readRecords(projectDir: string, root?: string): ReviewRecord[] {
	const dir = reviewsDir(projectDir, root);
	try {
		if (!ownDir(dir)) return [];
		return readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((name) => readRecord(join(dir, name)) ?? []);
	} catch {
		return [];
	}
}

/** Recorded rounds per reviewed SHA, newest first: the latest prompt's reviews combined to the worst verdict. */
export function readReviews(projectDir: string, root?: string): ReviewRound[] {
	const bySha = new Map<string, ReviewRecord[]>();
	for (const record of readRecords(projectDir, root)) bySha.set(record.sha, [...(bySha.get(record.sha) ?? []), record]);
	const combined: ReviewRound[] = [];
	for (const records of bySha.values()) {
		const latest = records.reduce((a, b) => (b.at > a.at ? b : a));
		const prompt = records.filter((r) => r.promptId === latest.promptId);
		const bases = [...new Set(prompt.flatMap((r) => (r.base ? [r.base] : [])))];
		combined.push({ sha: latest.sha, verdict: worst(prompt.map((r) => r.verdict)), promptId: latest.promptId, at: latest.at, bases });
	}
	return combined.sort((a, b) => b.at - a.at);
}

/**
 * Before a shell call runs: note the branch of a PR/MR it would open (`--head`/`-s`, else the current branch where
 * the command runs, following `cd` like checkReview). Where the guard can't follow the folder, or the segments
 * don't show the PR (a hidden landing the user confirmed), it notes the branch of every folder the command may
 * reach or names. settlePr registers them once the call has succeeded; a later push to such a branch updates the
 * PR, so it is a landing too.
 */
export function notePr(projectDir: string, callId: string, command: string, cwd: string, root?: string): void {
	// Every reading a shell may run (otherReadings): a PR any of them opens is noted.
	const notes = [command, ...otherReadings(command)].map((text) => prNotes(text, cwd));
	const unique = [...new Map(notes.flatMap((n) => n.branches).filter((b) => b.branch !== undefined).map((b) => [`${b.dir}\0${b.branch}`, b])).values()];
	if (unique.length === 0) return;
	const pending = readJson(projectDir, PENDING_FILE, root);
	pending[callId] = { prs: unique, at: Date.now(), last: notes.every((n) => n.last) };
	writeJson(projectDir, PENDING_FILE, pending, root);
}

/** The PR branches one reading of a command opens, and whether the PR step is its last. */
function prNotes(command: string, cwd: string): { branches: Array<{ branch: string | undefined; dir: string }>; last: boolean } {
	const branches: Array<{ branch: string | undefined; dir: string }> = [];
	// Not the last step: a later step may fail after the PR exists, so a failed call still registers it.
	let last = true;
	// `gh pr create --head owner:branch` (a fork) pushes to `branch`. A PR from one of several folders is noted in
	// each, so the repository it lands in has it.
	const head = (l: Extract<Landing, { kind: "pr" }>) => l.target?.replace(/^[^:]+:/, "");
	const prBranches = (l: Extract<Landing, { kind: "pr" }>, dirs: string[]) =>
		(dirs.length > 0 ? dirs : head(l) !== undefined ? [cwd] : []).map((dir) => ({ branch: head(l) ?? currentBranch(dir), dir }));
	// Every folder the texts' moves may reach, and any folder a move names where the guard can't follow it.
	const anywhere = (texts: string[]) => [...texts.flatMap((t) => reachable(t, cwd).dirs), ...namedFolders(command, cwd)];
	if (hiddenLanding(command)) {
		// The segments may miss a PR (the user confirmed it): read the texts that show it, from any folder they may reach.
		const { text, substitutions } = heredocs(command);
		const subs = [...quotedSubstitutions(text), ...substitutions];
		const prs = [text, ...subs].flatMap((t) => segmentsOf(tokenize(stripRedirects(t))).flatMap(({ raw }) => allLandings(raw.map((w) => w.replace(/^\(+|\)+$/g, "")).filter(Boolean))));
		const dirs = anywhere([text, ...subs]);
		for (const l of prs) if (l?.kind === "pr" && !l.merge && !l.repo) branches.push(...prBranches(l, dirs));
		last = false;
	}
	const shell = new Subshells(cwd, command);
	const segments = segmentsOf(tokenize(stripRedirects(command)));
	segments.forEach(({ raw, alone, before }, index) => {
		shell.enter(raw, before);
		const tokens = raw.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean);
		const prs = allLandings(tokens).filter((l): l is Extract<Landing, { kind: "pr" }> => l.kind === "pr" && !l.merge && !l.repo);
		const dir = shell.dir;
		if (shell.move(raw, alone, before) === undefined && prs.length > 0) {
			// After a move the guard doesn't follow (the user confirmed it), the PR may come from any folder the command may reach.
			const dirs = dir !== undefined ? [dir] : anywhere([command]);
			for (const l of prs) branches.push(...prBranches(l, dirs));
			if (index !== segments.length - 1) last = false;
		}
	});
	return { branches, last };
}

/** After the call: register its noted PR branches if it succeeded (or failed after the PR step), forget them if not. */
export function settlePr(projectDir: string, callId: string, ok: boolean, root?: string): void {
	const pending = readJson(projectDir, PENDING_FILE, root);
	const noted = pending[callId] as { prs?: unknown; branches?: unknown; branch?: unknown; last?: unknown } | undefined;
	if (!noted) return;
	delete pending[callId];
	for (const [id, entry] of Object.entries(pending)) {
		if (Date.now() - Number((entry as { at?: unknown }).at ?? 0) > PENDING_MAX_AGE_MS) delete pending[id];
	}
	writeJson(projectDir, PENDING_FILE, pending, root);
	// An entry noted before 0.34.0 has `branches` (before 0.21.2 one `branch`), from the project folder.
	const legacy = (Array.isArray(noted.branches) ? noted.branches : [noted.branch]).map((branch: unknown) => ({ branch, dir: projectDir }));
	const entries = (Array.isArray(noted.prs) ? noted.prs : legacy) as Array<{ branch?: unknown; dir?: unknown }>;
	if (!ok && noted.last !== false) return;
	// A PR branch belongs to the repository it was opened from: in a workspace, its own store.
	const stores = new Map<string, string[]>();
	for (const { branch, dir } of entries) {
		if (typeof branch !== "string" || branch === "" || typeof dir !== "string") continue;
		const store = storeFor(projectDir, dir, "prs");
		stores.set(store, [...(stores.get(store) ?? []), branch]);
	}
	for (const [store, names] of stores) {
		const prs = readPrs(store, root);
		for (const branch of names) prs[branch] = Date.now();
		writePrs(store, prs, root);
	}
}

/**
 * The open PR branches a landing in `where` checks: its repository's, and in a workspace the folder's own store's too,
 * which holds PRs registered before 0.34.0 and ones whose folder the guard couldn't tell.
 */
function prBranches(projectDir: string, where: string, remote: string, anchor: string, root?: string): string[] {
	const store = storeFor(projectDir, where, "prs");
	const own = openPrBranches(store, where, remote, anchor, root);
	// The folder's entries may be another repository's: only their age, not this repository's refs, retires them.
	return store === projectDir ? own : [...new Set([...own, ...openPrBranches(projectDir, where, remote, anchor, root, Date.now(), false)])];
}

/**
 * Branches of the PRs the agent opened that are still open. A merged one is dropped once the PR's head as the
 * remote last showed it (`<remote>/<branch>`, else the local branch) is on `anchor` (unless `merged` is false: the
 * entries may be another repository's); so is one older than 30 days.
 */
export function openPrBranches(projectDir: string, where: string, remote: string, anchor: string, root?: string, now = Date.now(), merged = true): string[] {
	const prs = readPrs(projectDir, root);
	let changed = false;
	for (const [branch, at] of Object.entries(prs)) {
		const tip = git(where, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}^{commit}`]) ?? git(where, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
		if (now - at > MAX_AGE_MS || (merged && tip !== undefined && isAncestor(where, tip, anchor))) {
			delete prs[branch];
			changed = true;
		}
	}
	if (changed) writePrs(projectDir, prs, root);
	return Object.keys(prs);
}

function readPrs(projectDir: string, root?: string): Record<string, number> {
	const raw = readJson(projectDir, PRS_FILE, root);
	return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number"));
}

function writePrs(projectDir: string, prs: Record<string, number>, root?: string): void {
	writeJson(projectDir, PRS_FILE, prs, root);
}

function readJson(projectDir: string, file: string, root?: string): Record<string, unknown> {
	try {
		const dir = reviewsDir(projectDir, root);
		if (!ownDir(dir)) return {};
		const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function writeJson(projectDir: string, file: string, value: Record<string, unknown>, root?: string): void {
	const dir = reviewsDir(projectDir, root);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (ownDir(dir)) writeAtomic(join(dir, file), JSON.stringify(value));
	} catch {
		// best effort: a lost entry only means a later push to that PR is not gated
	}
}

/**
 * The rounds of the chain that ends at `sha`, newest first: from the round recorded for `sha`, each round's base
 * (of parallel reviewers' bases, one that continues the chain) back to the round whose range starts on the remote
 * base. A failed run (no range), an empty range or a repeat ends it, and so do MAX_CHAIN links.
 */
export function reviewChain(projectDir: string, sha: string, root?: string): Array<{ sha: string; base: string | undefined; verdict: Verdict }> {
	const rounds = new Map(readReviews(projectDir, root).map((r) => [r.sha, r]));
	const base = baseBranch(projectDir);
	const anchor = base === undefined ? undefined : anchorRef(projectDir, "origin", base);
	const chain: Array<{ sha: string; base: string | undefined; verdict: Verdict }> = [];
	const seen = new Set<string>();
	for (let round = rounds.get(sha); round && !seen.has(round.sha) && chain.length < MAX_CHAIN; ) {
		seen.add(round.sha);
		const current = round;
		const ends = (b: string) => b === current.sha || (anchor !== undefined && isAncestor(projectDir, b, anchor));
		const next = round.bases.find((b) => rounds.has(b) && !ends(b)) ?? round.bases[0];
		chain.push({ sha: round.sha, base: next, verdict: round.verdict });
		if (next === undefined || ends(next)) break;
		round = rounds.get(next);
	}
	return chain;
}

/** The number of the round that follows `chain` (newest first), counted from the last Yes: a Yes closes a converged scope. */
export function roundNumber(chain: Array<{ verdict: Verdict }>): number {
	const yes = chain.findIndex((r) => passes(r.verdict));
	return (yes === -1 ? chain.length : yes) + 1;
}

/**
 * The review rounds since the branch's last passing verdict (a Yes, a carried Yes or the user's waiver): from HEAD back
 * to that commit, or to the remote base, each reviewed commit counts once per prompt that reviewed it, so parallel
 * reviewers are one round and a later round in the same prompt is another.
 */
export function branchRounds(where: string, projectDir: string, root?: string): number {
	const base = baseBranch(where);
	if (base === undefined) return 0;
	const commits = lines(git(where, ["rev-list", `--max-count=${MAX_ROUND_COMMITS}`, "HEAD", `^${anchorRef(where, "origin", base)}`]));
	const bySha = new Map<string, ReviewRecord[]>();
	for (const record of readRecords(storeFor(projectDir, where, "verdicts"), root)) bySha.set(record.sha, [...(bySha.get(record.sha) ?? []), record]);
	const rounds = new Set<string>();
	for (const sha of commits) {
		const records = bySha.get(sha) ?? [];
		if (records.some((r) => passes(r.verdict))) break;
		for (const r of records) rounds.add(`${sha}\0${r.promptId}`);
	}
	return rounds.size;
}

/**
 * A waiver is the user's word: a shell call that starts Claude Code or pi with the waive-review command (a nested
 * session whose prompt hook would record it) is refused, in every reading of the command. Only the program a segment
 * runs counts (after `NAME=value` and wrappers such as `env` or `npx`), and only the script of `sh -c`/`bash -c` or
 * `eval` is read again, so a commit message or a grep that names them passes.
 */
export function checkWaiverLaunch(command: string): GuardDecision | undefined {
	const reason = "Only the user waives a review: they type the waive-review command (`/eng-kit:waive-review` in Claude Code, `/waive-review` in pi or a project install) as their own prompt. Ask them; don't start a session with it.";
	return judgeReadings(command, (text) => (launchesWaiver(text, 0) ? { action: "block", reason } : undefined));
}

const LAUNCH_WRAPPERS = new Set(["env", "npx", "bunx", "pnpx", "exec", "command", "nohup", "time", "timeout", "sudo", "nice"]);
const LAUNCH_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Whether `text` starts claude or pi while it names waive-review anywhere (a pipe or heredoc can feed it), a few levels deep. */
function launchesWaiver(text: string, depth: number): boolean {
	const mentioned = /waive-review/i.test(text);
	for (const words of splitSegments(tokenize(text))) {
		let i = 0;
		while (i < words.length) {
			const word = unwrapToken(words[i]!);
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
				i += 1;
				continue;
			}
			const wrapper = commandName(word);
			if (!LAUNCH_WRAPPERS.has(wrapper)) break;
			i += 1;
			while (i < words.length && (words[i]!.startsWith("-") || (wrapper === "timeout" && /^\d/.test(words[i]!)) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))) i += 1;
		}
		if (i >= words.length) continue;
		const name = commandName(unwrapToken(words[i]!)).replace(/\.(exe|cmd|bat|ps1)$/, "");
		if (mentioned && (name === "claude" || name === "claude-code" || name === "pi")) return true;
		if (depth >= 3) continue;
		if (LAUNCH_SHELLS.has(name)) {
			const flag = words.findIndex((w, k) => k > i && /^-[a-z]*c[a-z]*$/.test(w));
			if (flag >= 0 && words[flag + 1] !== undefined && launchesWaiver(words[flag + 1]!, depth + 1)) return true;
		}
		if (name === "eval" && launchesWaiver(words.slice(i + 1).join(" "), depth + 1)) return true;
	}
	return false;
}

/** What the sent-commit gate weighs: which checks must have passed on the commit sent, and how to say it. */
export interface SentCommitOptions {
	/** Whether those checks passed on a commit: `true`, what must happen first, or `cannot` (the gate then asks why). */
	fastAt: VerifiedAt;
	/** How to run them, as a phrase (see `DispatchState`). */
	verifyLine: string;
	/** The reason's first word: "Fast checks" (`checks: "ci"`, the default) or "Checks" (`review: "server"` alone). */
	label?: string;
	/** What follows the reason; default " CI runs the rest." */
	rest?: string;
	/** The verification commands, which may run before the push in the same command, as read-only steps may. */
	verify?: string[];
	powershell?: boolean;
	/** Whether a listed path (relative to the repository `where`) is one the content key reads; others aren't named as a difference. */
	keyed?: (where: string, path: string) => boolean;
}

/**
 * Under the gate modes: a push or a new PR/MR is refused unless the checks passed on the commit it sends (`fastAt`).
 * A commit, switch or other ref move before the push in the same command hides which commit it sends: the push must
 * run on its own. A source that doesn't resolve, and a check that can't be made, ask, naming why.
 */
export function checkFastLanding(command: string, cwd: string, options: SentCommitOptions): GuardDecision | undefined {
	return judgeReadings(command, (text) => fastGate(text, cwd, options));
}

function fastGate(command: string, cwd: string, options: SentCommitOptions): GuardDecision | undefined {
	const label = options.label ?? "Fast checks";
	const rest = options.rest ?? " CI runs the rest.";
	const shell = new Subshells(cwd, command);
	let unsafeBefore = false;
	for (const { raw, alone, before } of segmentsOf(tokenize(stripRedirects(command)))) {
		shell.enter(raw, before);
		const tokens = raw.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean);
		const several = tokens.some((t) => OPERATOR_WORD.test(t) || BARE_OPERATORS.has(t.replaceAll("\0", "")));
		const found = allLandings(tokens);
		if (found.every((l) => l.kind === "commit")) {
			if (found.length > 0 || several || (shell.move(raw, alone, before) !== "plain" && !isSafe(tokens, options.verify ?? [], tokens, options.powershell))) unsafeBefore = true;
			continue;
		}
		const dir = shell.dir;
		for (const l of found) {
			// A commit or a local merge makes a new commit: a later push sends that, not what the guard sees now.
			if (l.kind === "commit" || l.kind === "merge") {
				unsafeBefore = true;
				continue;
			}
			// A PR merge is the review gate's; a push that deletes a branch sends no commit.
			if (l.kind === "pr" && l.merge) continue;
			if (l.kind === "push" && tokens.some((t) => t === "--delete" || t === "-d")) continue;
			if (unsafeBefore || several) {
				return { action: "block", reason: `${label}: this command runs a step before it pushes that may commit or move a ref (only read-only steps and the verification commands may come first), so the guard can't tell which commit it sends. Run the push as its own command.` };
			}
			const where = dir === undefined ? undefined : "dir" in l && l.dir ? follow(dir, l.dir) : dir;
			if (where === undefined) return { action: "block", reason: `${label}: can't tell which checkout this command pushes from. Run it from the checkout itself.` };
			for (const ref of sentRefs(l)) {
				// A PR head written as `owner:branch` is that branch here.
				const source = l.kind === "pr" ? ref.replace(/^[^:/]+:/, "") : ref;
				const sha = git(where, ["rev-parse", "--verify", "--quiet", `${source}^{commit}`]);
				if (!sha) {
					return { action: "confirm", reason: `${label}: can't resolve ${source} to a commit here (a branch only on the remote, or one this command makes), so the guard can't check what it sends.` };
				}
				const verified = options.fastAt(where, sha);
				if (verified === true) continue;
				if (typeof verified === "object") return { action: "confirm", reason: `${label}: can't check ${short(sha)} before it goes to the remote: ${verified.cannot}.` };
				return { action: "block", reason: `${label}: ${short(sha)} goes to the remote once ${verified}: run ${options.verifyLine}, then push again.${differs(where, sha, options.keyed)}${rest}` };
			}
		}
	}
	return undefined;
}

/** Why running the checks may not clear the gate: they key the working tree, which isn't that commit. */
function differs(where: string, sha: string, keyed: (where: string, path: string) => boolean = () => true): string {
	const head = git(where, ["rev-parse", "--verify", "--quiet", "HEAD"]);
	if (head !== sha) return ` The checks run on the working tree, which holds ${head ? short(head) : "no commit"}, not ${short(sha)}: check it out first.`;
	// Porcelain paths are the repository's, from its top folder, whatever folder the push runs in.
	const top = git(where, ["rev-parse", "--show-toplevel"]) ?? where;
	const listed = (gitRaw(where, ["status", "--porcelain", "--untracked-files=all"]) ?? "")
		.split("\n")
		.map((l) => l.slice(3).trim())
		.filter((p) => p !== "" && keyed(top, p));
	if (listed.length === 0) return "";
	const shown = listed.slice(0, 5).join(", ") + (listed.length > 5 ? `, and ${listed.length - 5} more` : "");
	return ` The working tree differs from that commit (${shown}), and the checks key the working tree: commit, stash or ignore those first.`;
}

/** The refs whose commits a push or a new PR sends: each refspec's source (HEAD without one), or the PR's head branch. */
function sentRefs(l: Exclude<Landing, { kind: "commit" } | { kind: "merge" }>): string[] {
	if (l.kind === "pr") return [l.target ?? "HEAD"];
	if (l.all || l.refspecs.length === 0) return ["HEAD"];
	return l.refspecs.map((r) => r.replace(/^\+/, "").split(":")[0]!).filter((r) => r !== "");
}

/** What `checkReviewDispatch` weighs before a kit reviewer runs. */
export interface DispatchState {
	/** Edits since the last passing run of the checks. */
	unverified: boolean;
	/** The checks the edits owe. */
	owed: string[];
	/** How to run them, as a phrase: "`node <kit>/scripts/verify.ts` as a command of its own", "the run_verification tool". */
	verifyLine: string;
	/** `branchRounds` of the branch under review. */
	rounds: number;
}

/** Before a kit reviewer runs: refuse a review of unverified edits, and ask the user before a third round without a Yes. */
export function checkReviewDispatch(state: DispatchState): GuardDecision | undefined {
	if (state.unverified && state.owed.length > 0) {
		return {
			action: "block",
			reason: `The reviewer runs only on verified code, and these checks haven't passed on the current edits: ${state.owed.map((c) => `\`${c}\``).join(", ")}. Run ${state.verifyLine}, then dispatch the review.`,
		};
	}
	if (state.rounds >= MAX_ROUNDS) {
		return {
			action: "confirm",
			reason: `This branch has had two review rounds without a Yes. The user decides: ship it as it is (they type the waive-review command), fix the open findings without another round (then waive-review), or run another round (allow this call).`,
		};
	}
	return undefined;
}

/** The highest finding number per prefix (`F`, `S`, `T`, `C`) in the reports of the chain's rounds, so a new finding never reuses an old ID. */
export function highestFindingIds(projectDir: string, chain: Array<{ sha: string }>, root?: string): Record<string, number> {
	const highest: Record<string, number> = {};
	for (const { sha } of chain) {
		for (const { report } of readReports(projectDir, sha, root)) {
			for (const m of report.matchAll(/(?<![\w-])([FSTC])(\d{1,3})(?![\w-])/g)) highest[m[1]!] = Math.max(highest[m[1]!] ?? 0, Number(m[2]));
		}
	}
	return highest;
}

/** The reports of the latest round of reviews of `sha`, for a repeat round to re-check (see scripts/review-log.ts). */
export function readReports(projectDir: string, sha: string, root?: string): Array<{ run: string; verdict: Verdict; report: string }> {
	const dir = reviewsDir(projectDir, root);
	let names: string[];
	try {
		if (!ownDir(dir)) return [];
		names = readdirSync(dir).filter((n) => n.startsWith(`${sha}.`) && n.endsWith(".json"));
	} catch {
		return [];
	}
	const records = names.flatMap((name) => {
		const record = readRecord(join(dir, name));
		return record ? [{ run: name.split(".")[2] ?? "none", record }] : [];
	});
	const latest = records.reduce<(typeof records)[number] | undefined>((a, b) => (!a || b.record.at > a.record.at ? b : a), undefined);
	if (!latest) return [];
	return records
		.filter((r) => r.record.promptId === latest.record.promptId)
		.map((r) => ({ run: r.run, verdict: r.record.verdict, report: r.record.report ?? "(no report stored for this run)" }));
}

/**
 * Block (or ask before) landing code on the base branch that no passing review covers. `cwd` is where the
 * command starts; `cd <dir>` and `git -C <dir>` in it are followed, so a worktree's branch is checked there.
 * Anything the guard can't follow (a variable, a nested subshell, another repository) fails closed.
 */
export function checkReview(command: string, cwd: string, projectDir: string, options: ReviewGateOptions, root?: string): GuardDecision | undefined {
	// Also as other shells read it (otherReadings); the stricter decision wins.
	return judgeReadings(command, (text) => reviewGate(text, cwd, projectDir, options, root));
}

function reviewGate(command: string, cwd: string, projectDir: string, options: ReviewGateOptions, root?: string): GuardDecision | undefined {
	const visible = checkSegments(command, cwd, projectDir, options, root);
	if (hiddenLanding(command)) {
		// A question must still say why a landing the guard can see isn't covered.
		const also = visible?.reason ? ` Also: ${visible.reason}` : "";
		return decision(options.missing, `the guard can't read where this command lands: a heredoc body hides a landing, or one sits in a substitution in double quotes or in an unquoted heredoc body. Run the landing as its own command, outside any substitution.${also}`, options);
	}
	return visible;
}

/** An operator the tokenizer re-quoted because it was quoted or escaped (`';'`): an argument to bash, a separator elsewhere. */
const OPERATOR_WORD = /^'(&&|\|\||;|\||&|\n)'$/;
/** The operators a marked word (`$'\;'` is `\0;`) may read as without its mark. */
const BARE_OPERATORS = new Set(["&&", "||", ";", "|", "&", "\n"]);

/** The review gate over the landings the command's segments show. */
function checkSegments(command: string, cwd: string, projectDir: string, options: ReviewGateOptions, root?: string): GuardDecision | undefined {
	const shell = new Subshells(cwd, command);
	// The same segments as below, each with the folder it runs in as far as the guard can place it.
	const placed = options.workspace ? segmentFolders(command, cwd, options.powershell) : [];
	let unsafeBefore = false;
	// A waived commit asks the user, but only once nothing else this command lands is refused; the question names them all.
	const asked: string[] = [];
	// A parenthesis in quotes or after a backslash is an argument: the tokenizer drops its quotes, so only a command
	// without one may drop a word that was a subshell's parenthesis alone (as Subshells tells them apart).
	const count = (s: string) => s.match(/[()]/g)?.length ?? 0;
	const textParens = count(command) !== count(blankQuoted(command).replace(/\\./g, ""));
	for (const [index, { raw, alone, before }] of segmentsOf(tokenize(stripRedirects(command))).entries()) {
		shell.enter(raw, before);
		const tokens = raw.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean);
		// Every call in the segment counts: `find … -exec git commit … \; -exec git merge …` runs both.
		const found = allLandings(tokens);
		// A quoted operator word means the segment runs several commands (`find … -exec … \; -exec …`, PowerShell's `\;`):
		// none of it is a safe step, and a landing in it may follow a switch or a commit.
		const several = tokens.some((t) => OPERATOR_WORD.test(t) || BARE_OPERATORS.has(t.replaceAll("\0", "")));
		if (found.every((l) => l.kind === "commit")) {
			// A subshell's own parentheses go, and a word that was only those parentheses (`( git status )`) with them.
			const edges = raw
				.map((t, i) => (i === 0 ? t.replace(/^\(+/, "") : t))
				.map((t, i, all) => (i === all.length - 1 ? t.replace(/\)+$/, "") : t))
				.filter((t, i) => t !== "" || raw[i] === "" || textParens);
			if ((shell.move(raw, alone, before) !== "plain" && !isSafe(tokens, options.verify, edges, options.powershell)) || several) unsafeBefore = true;
			continue;
		}
		const dir = shell.dir;
		if (several) unsafeBefore = true;
		for (const l of found) {
			if (l.kind === "commit") {
				unsafeBefore = true;
				continue;
			}
			// A new PR lands nothing by itself; with prWithoutYes it needs no Yes (CI and a server review run on it).
			if (l.kind === "pr" && !l.merge && options.prWithoutYes) continue;
			// After a switch or commit in the same command, a merge may land on the base: its target is unknown.
			if (l.kind === "merge" && unsafeBefore) {
				return decision(options.missing, "this command moves HEAD before it merges, so the guard can't see where the merge lands. Run the merge as its own command.", options);
			}
			if (l.kind === "merge" && dir !== undefined && !landsOnBase(l, dir)) {
				unsafeBefore = true;
				continue;
			}
			const where = dir === undefined ? undefined : "dir" in l && l.dir ? follow(dir, l.dir) : dir;
			if (where === undefined || (l.kind === "pr" && l.repo) || (options.workspace && placed[index]?.dir === undefined)) {
				return decision(options.missing, "can't tell which checkout this command lands from (a variable, `$(…)`, a nested subshell, a missing folder or another repository). Run it from the checkout itself.", options);
			}
			if (options.workspace) {
				// A PR naming its repository another way, a folder outside git, or a checkout nested in another repository's
				// folder: the landing's repository isn't the one this folder belongs to.
				const named = l.kind === "pr" && (/\bGH_REPO\b/.test(command) || process.env.GH_REPO !== undefined || /^https?:\/\//.test(l.target ?? ""));
				const top = git(where, ["rev-parse", "--show-toplevel"]);
				const repo = options.repoOf?.(where);
				// A checkout sharing the repository's git common dir is the repository (its own worktree); any other is not.
				const common = (dir: string) => ((out) => (out === undefined ? undefined : safeRealpath(out)))(git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
				if (named || top === undefined || repo === undefined || common(top) !== common(repo)) {
					return decision(options.missing, "can't tell which repository this command lands in (a repository named by GH_REPO or a URL, a folder outside git, or a checkout nested in another repository). Run it from the repository's folder without naming the repository.", options);
				}
			}
			if (git(where, ["rev-parse", "--git-dir"]) === undefined) {
				if (where !== cwd) return decision(options.missing, `${where} is not a git checkout, so the guard can't see what this command lands.`, options);
				continue;
			}
			if (options.waived?.(where)) continue;
			const base = baseBranch(where);
			if (!base) continue;
			const land = l.kind === "push" ? withDestination(l, where) : l;
			const remote = land.kind === "push" && land.remote ? land.remote : "origin";
			// With prWithoutYes a PR branch isn't a landing: only the base is.
			const refs = targets(land, where, base, land.kind === "push" && !options.prWithoutYes ? prBranches(projectDir, where, remote, anchorRef(where, remote, base), root) : []);
			if (refs.length === 0) continue;
			if (unsafeBefore) {
				return decision(options.missing, "this command runs a step before it lands that may commit or move a ref (only read-only steps and the project's verification commands may come first), so the guard can't see what it lands. Run the landing as its own command.", options);
			}
			for (const ref of refs) {
				if (ref === undefined) {
					return { action: "confirm", reason: "Review gate: can't tell locally which commit this PR/MR merge lands. Check that its head commit has a Yes review, or merge it by branch name." };
				}
				const problem = uncovered(where, projectDir, base, ref, remote, root, options.verifiedAt);
				if (problem?.kind === "ask") asked.push(problem.text);
				else if (problem?.kind === "plain") return { action: options.missing, reason: `Review gate: ${problem.text}` };
				else if (problem) return decision(options.missing, problem.text, options);
				// Only a local landing (a push to the base, a local merge): a PR merge lands the head CI ran on.
				const checked = options.baseChecks && l.kind !== "pr" ? baseChecked(where, base, ref, remote, options.baseChecks, options.missing) : undefined;
				if (checked?.action === "confirm") asked.push(checked.reason!.replace(/^Review gate: /, ""));
				else if (checked) return checked;
			}
		}
	}
	return asked.length === 0 ? undefined : { action: "confirm", reason: `Review gate: ${[...new Set(asked)].join(" ")}` };
}

/** The landings (not commits) of a command's segments, counted by what each lands where, so a message's text doesn't count. */
function landings(command: string): Map<string, number> {
	const found = new Map<string, number>();
	for (const { raw } of segmentsOf(tokenize(stripRedirects(command)))) {
		const words = raw.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean);
		for (const l of allLandings(words)) if (l.kind !== "commit") found.set(JSON.stringify(l), (found.get(JSON.stringify(l)) ?? 0) + 1);
	}
	return found;
}

/**
 * A landing the segments don't show: an apostrophe in a heredoc body opens a quote the shell never sees and
 * swallows the lines after it, and a substitution in double quotes stays one word although it runs.
 */
function hiddenLanding(command: string): boolean {
	const { text, substitutions } = heredocs(command);
	// Each landing as many times as it appears: a landing-like line in a heredoc body, or a repeat of a visible
	// landing, must not stand in for a hidden one.
	const seen = landings(command);
	// A substitution is read without its comments too: an apostrophe in one would swallow its next lines.
	return [...landings(text)].some(([l, n]) => n > (seen.get(l) ?? 0)) || [...quotedSubstitutions(text), ...substitutions].some((s) => landings(s).size > 0 || landings(withoutComments(s) ?? s).size > 0);
}

/** Folders named after any move word, `$(cd x`, `` `cd x`` and `(cd x` included, that exist from `cwd`. */
function namedFolders(command: string, cwd: string): string[] {
	const tokens = tokenize(command);
	return tokens.flatMap((t, i) => {
		if (!MOVES.has(bare(t).split(/\$\(|`|\(/).pop()!)) return [];
		const arg = tokens.slice(i + 1).find((w) => !bare(w).startsWith("-"))?.replace(/[)`]+$/, "");
		// A marked folder (`$"…"`) also as it likely reads without its mark: more folders only check more branches.
		return arg === undefined ? [] : [...new Set([arg, bare(arg)])].flatMap((a) => follow(cwd, a) ?? []);
	});
}

/**
 * The reviewer's shell (Claude Code tells the hook which subagent runs the call). Fail closed: only a short list
 * of inspection commands, git's read-only subcommands without their writing or program-running options, a
 * worktree at an absolute temp path for another revision, the project's verification commands and the kit's own
 * review-log. Anything the parser might misread (a backslash, `$`, backticks, parentheses, braces, `<`, a glob, `>`
 * other than the stderr and null redirections, a background `&`) is refused, so the reviewer can't change what it judges.
 */
export function checkReviewerCommand(command: string, cwd: string, verify: string[], kitRoot: string): GuardDecision | undefined {
	const refuse = (what: string): GuardDecision => ({
		action: "block",
		reason: `The reviewer is read-only: ${what} is not allowed in its shell. Use git diff/log/show/blame, \`git worktree add <absolute temp dir> <sha>\` for another revision, cat/head/tail/grep/wc/ls, the project's verification commands and review-log; read files with the Read and Grep tools.`,
	});
	// A glob (`*`, `?`, `[`) could expand into a planted file name such as `--output=a.txt`.
	if (/[\\$`(){}<*?[]/.test(command)) return refuse("a backslash, `$`, a backtick, parentheses, braces, `<` or a glob");
	// PowerShell splits words on other blanks, and bash with `igncr` drops `\r` (otherReadings): the allowlist reads one split.
	if (/[^\S \t\n]|\u0085/u.test(command)) return refuse("a blank other than a space, tab or line end");
	// A comment may hide the lines after it from the allowlist (an apostrophe in it opens a quote the shell never sees).
	if (withoutComments(command) !== undefined) return refuse("a comment");
	const bare = command.replace(/(^|\s)(?:2>&1|2>\/dev\/null|&?>\/dev\/null)(?=\s|$)/g, " ");
	if (bare.includes(">") || /\btee\b/.test(bare)) return refuse("a writing redirection or tee");
	const all = tokenize(bare);
	if (all.includes("&")) return refuse("a background `&`");
	let dir = cwd;
	for (const tokens of splitSegments(all)) {
		if (tokens.length === 0) continue;
		if (tokens[0] === "cd") {
			const next = tokens.length === 2 && tokens[1] !== "-" ? follow(dir, tokens[1]) : undefined;
			if (next === undefined) return refuse(`\`${tokens.join(" ")}\` (a cd the guard can't follow)`);
			dir = next;
			continue;
		}
		if (!reviewerMay(tokens, dir, verify, kitRoot)) return refuse(`\`${tokens.join(" ")}\``);
	}
	return undefined;
}

/** Commands with no option that writes a file or runs a program. */
const REVIEWER_COMMANDS = new Set(["cat", "head", "tail", "grep", "wc", "ls", "pwd", "echo", "true"]);
const REVIEWER_GIT = new Set(["diff", "show", "log", "status", "blame", "rev-parse", "merge-base", "ls-files", "ls-tree", "cat-file", "shortlog", "describe"]);
/** git options that write a file or run a program; git accepts any unambiguous abbreviation of a long option. */
const GIT_WRITING_OPTIONS = ["--output", "--ext-diff"];

function reviewerMay(tokens: string[], dir: string, verify: string[], kitRoot: string): boolean {
	const [cmd = ""] = tokens;
	if (REVIEWER_COMMANDS.has(cmd)) return true;
	if (verify.some((v) => splitSegments(tokenize(v)).some((seg) => seg.length === tokens.length && seg.every((t, i) => t === tokens[i])))) return true;
	if (cmd === "node") return tokens.length === 3 && resolve(dir, tokens[1]!) === join(kitRoot, "scripts", "review-log.ts");
	if (cmd !== "git") return false;
	let i = 1;
	// Of git's own options only `-C <dir>` and `--no-pager`: `-c`, `--git-dir`, `--exec-path` and the rest are refused.
	while (tokens[i]?.startsWith("-")) {
		if (tokens[i] === "-C" && tokens[i + 1] !== undefined) i += 2;
		else if (tokens[i] === "--no-pager") i += 1;
		else return false;
	}
	const sub = tokens[i] ?? "";
	const args = tokens.slice(i + 1);
	const end = args.indexOf("--");
	const options = (end === -1 ? args : args.slice(0, end)).filter((t) => t.startsWith("--")).map((t) => t.split("=")[0]!);
	if (options.some((o) => o.length >= 4 && GIT_WRITING_OPTIONS.some((w) => w.startsWith(o)))) return false;
	if (REVIEWER_GIT.has(sub)) return true;
	if (sub !== "worktree") return false;
	const [action, ...rest] = args;
	if (action === "list") return rest.length === 0;
	const flags = rest.filter((t) => t.startsWith("-"));
	const positional = rest.filter((t) => !t.startsWith("-"));
	if (action === "add") return flags.every((f) => ["--detach", "-q", "--quiet"].includes(f)) && positional.length === 2 && inTemp(positional[0]!);
	if (action === "remove") return flags.every((f) => ["--force", "-f"].includes(f)) && positional.length === 1 && inTemp(positional[0]!);
	return false;
}

/** Whether an absolute path, written without `..`, is in the temp folder. */
function inTemp(path: string): boolean {
	if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) return false;
	const target = path.replaceAll("\\", "/");
	return [tmpdir(), safeRealpath(tmpdir()), "/tmp", "/private/tmp"].some((t) => target.startsWith(`${t.replaceAll("\\", "/")}/`));
}

/**
 * Commands that write the review gate's own state: a verdict record (block) or the guard config (ask).
 * The path rules cover Edit/Write; this covers the shell, following `cd`. An interpreter one-liner can still hide a path.
 * `children`: outside git, a first-level folder's `guardConfig` (a workspace repository's, or one made before its
 * `git init`) is a gate file too.
 */
export function checkGateFiles(command: string, cwd: string, projectDir: string, guardConfig: string, children = false, stateDir?: string): GuardDecision | undefined {
	// Also as other shells read it (otherReadings); the stricter decision wins.
	return judgeReadings(command, (text) => gateFiles(text, cwd, projectDir, guardConfig, children, stateDir));
}

function gateFiles(command: string, cwd: string, projectDir: string, guardConfig: string, children: boolean, stateDir?: string): GuardDecision | undefined {
	const redirects = writes(command);
	const config = resolve(projectDir, guardConfig).replaceAll("\\", "/");
	const records = [join(tmpdir(), "eng-kit", "reviews"), safeRealpath(tmpdir()) + "/eng-kit/reviews"].map((p) => p.replaceAll("\\", "/"));
	// The verify script's run records (the Claude edition's verify gate reads them) are as forgeable as the review records.
	const runRecords = [join(tmpdir(), "eng-kit", "runs"), safeRealpath(tmpdir()) + "/eng-kit/runs"].map((p) => p.replaceAll("\\", "/"));
	const realProject = canonical(projectDir);
	const { dirs, unknown } = reachable(command, cwd);
	// The tokens lose the `<` of `<(…)`, so a process substitution is found in the text.
	const processSubst = /[<>]\(/.test(blankQuoted(command).replace(/\\./g, ""));
	// In a command the guard can't read (a comment or heredoc may swallow the next line), no step is read-only.
	const readable = plainShell(command);
	const state = stateDir === undefined ? [] : [stateDir, canonical(stateDir)].map((p) => p.replaceAll("\\", "/"));
	let ask: GuardDecision | undefined;
	for (const { full, words, redirected } of moveSegments(command)) {
		const tokens = full.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean);
		// A plain move writes nothing; a move with a redirection on it is checked like any command.
		const move = parseMove(words.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean));
		// A substitution runs its own command, and `--output` (or an abbreviation git accepts) makes git write a file.
		// A marked option (`$"--output=…"`) is read without its mark too.
		const runs = processSubst || tokens.some((t) => /\$\(|`/.test(t) || bare(t).startsWith("--ou"));
		if (move !== undefined && move !== "other" && !redirected && !runs) continue;
		const sub = tokens.find((t, i) => i > 0 && !t.startsWith("-"));
		// A re-quoted operator word (`\;`) is a separator in PowerShell, so such a segment is never read-only.
		const operatorWord = tokens.some((t) => OPERATOR_WORD.test(t));
		const readOnly = readable && !redirects && !runs && !operatorWord && ((READ_ONLY.has(tokens[0] ?? "") && !tokens.some((t) => WRITING[tokens[0]!]?.test(bare(t)))) || (tokens[0] === "git" && READ_ONLY_GIT.has(sub ?? "")));
		if (readOnly) continue;
		// A path may follow `=` (`of=…`, `--output=…`), or be a word of a substitution kept whole by its quotes.
		const inner = (t: string) => (/\$\(|`/.test(t) ? tokenize(t.replace(/^.*?(\$\(|`)/, "").replace(/[)`]+$/, "")) : []);
		// zsh's `>!` loses only its `>` to the tokens.
		// A marked word (`$"…"`) also counts without its mark, each form with its derived paths: more candidates only block more.
		const candidates = [...new Set(tokens.flatMap((t) => [t, bare(t)]))].flatMap((t) => [t, t.slice(t.indexOf("=") + 1), t.replace(/^!/, ""), ...inner(t)]);
		const paths = dirs.flatMap((dir) => candidates.map((t) => resolve(dir, t.replace(/^~(?=\/)/, homedir())).replaceAll("\\", "/")));
		// Each word where it really leads: `~`, `$HOME`, `$TMPDIR` or `$CLAUDE_PLUGIN_DATA` expanded, symlinks resolved.
		const real = dirs.flatMap((dir) => [...new Set(candidates)].map((t) => canonical(resolve(dir, expandHome(t))).replaceAll("\\", "/")));
		// On macOS and Windows a path in any letter case, or with a letter the file system folds, opens the same folder:
		// compare folded (foldPath), as written and by the real path.
		const folded = [...paths, ...real].map(foldPath);
		const under = (roots: string[]) => folded.some((p) => roots.some((r) => p === r || p.startsWith(`${r}/`)));
		const named = candidates.some((t) => [t, posix.normalize(t)].some((p) => /^\$\{?tmpdir\}?\/*eng-kit\/reviews(\/|$)/.test(foldPath(p))));
		if (named || under(records.map(foldPath))) {
			return { action: "block", reason: "Review records are written only by the guard, from the reviewer's own report. Dispatch the reviewer instead." };
		}
		const namedRuns = candidates.some((t) => [t, posix.normalize(t)].some((p) => /^\$\{?tmpdir\}?\/*eng-kit\/runs(\/|$)/.test(foldPath(p))));
		if (namedRuns || under(runRecords.map(foldPath))) {
			return { action: "block", reason: "Verify-run records are written only by the verify script. Run it instead." };
		}
		// The kit's session state by its path as written, its real path, `~` or a `$HOME`, `$TMPDIR` or
		// `$CLAUDE_PLUGIN_DATA` word; a parent folder only when the command removes or moves it.
		if (state.length > 0) {
			const shallow = new Set(["/", homedir(), tmpdir(), canonical(tmpdir())].map((p) => p.replaceAll("\\", "/")));
			const head = tokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) ?? "";
			// The programs run in any letter case on macOS and Windows.
			const removes = ["rm", "rmdir", "mv", "unlink"].includes(commandName(head));
			if (real.some((p) => state.some((s) => p === s || p.startsWith(`${s}/`) || (removes && s.startsWith(`${p}/`) && !shallow.has(p))))) {
				return { action: "block", reason: "The kit's session state is written only by its hooks." };
			}
		}
		const childConfigs = () => [...paths.map((p) => [projectDir, p]), ...real.map((p) => [realProject, p])].some(([dir, p]) => childConfig(dir!, p!, guardConfig));
		if (folded.includes(foldPath(config)) || tokens.some((t) => foldPath(t).endsWith(guardConfig)) || (children && childConfigs())) {
			ask ??= { action: "confirm", reason: `This command may change ${guardConfig}, which decides what the guard blocks. Loosening it is the user's call; show them the change first.` };
		}
		if (unknown) {
			ask ??= { action: "confirm", reason: "This command changes folders in a form the guard doesn't follow (a variable, several operands, a comment or substitution, a move inside a group, pipeline or condition), so it can't tell whether a later step writes into the review records. Use a plain `cd <folder>`, or confirm." };
		}
	}
	return ask;
}

/** A word with `~`, `$HOME`, `$TMPDIR` or `$CLAUDE_PLUGIN_DATA` in front, as the shell would expand it. */
function expandHome(word: string): string {
	return word
		.replace(/^~(?=\/|$)/, homedir())
		.replace(/^\$\{?HOME\}?(?=\/|$)/, homedir())
		.replace(/^\$\{?TMPDIR\}?(?=\/|$)/, tmpdir())
		// The shell's TMPDIR may end in `/`, so `${TMPDIR}eng-kit` is a path in it.
		.replace(/^\$\{TMPDIR\}(?=[^/])/, `${tmpdir()}/`)
		.replace(/^\$\{?CLAUDE_PLUGIN_DATA\}?(?=\/|$)/, process.env.CLAUDE_PLUGIN_DATA ?? "\0");
}

/** Whether `path` is `<projectDir>/<one folder>/<guardConfig>`. */
function childConfig(projectDir: string, path: string, guardConfig: string): boolean {
	const rel = relative(projectDir, path).replaceAll("\\", "/");
	const slash = rel.indexOf("/");
	return slash > 0 && !rel.startsWith("../") && foldPath(rel.slice(slash + 1)) === guardConfig;
}

/** A mark (`\0`, a word bash and zsh may read differently) or a character the shell may expand into other words: a
 * variable or substitution, braces, a glob, and PowerShell's `,` and `@`; quoted too, since the tokenizer drops the
 * quotes. A comment is read away by withoutComments. */
const SHELL_EXPANDS = /[\0$`(){}*?[\],@]/;
/** `git branch` options that only list branches; git also accepts unambiguous prefixes (`--forc`), which are refused. */
const BRANCH_LIST_OPTIONS = new Set(["-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose", "--show-current", "--color", "--no-color", "--column", "--no-column", "-i", "--ignore-case"]);
/** `git branch` options that take a commit or pattern: with one of them, the other words are its operands, not a new branch. */
const BRANCH_LIST_MODE = new Set(["-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"]);

/**
 * A git call whose global options and `branch`/`remote` forms neither move a ref nor change where a push goes. An
 * allowlist: only `-C <dir>`, `--no-pager` and `-P` before the subcommand (`-c`, `--config-env`, `--git-dir`… may run
 * a program or read another repository), `git branch` and `git remote` only in their listing forms, `fetch` with no
 * `:` in any word, and the other SAFE_GIT subcommands, whose options are not checked. A marked word or
 * one the shell may expand is never safe: the guard can't tell which arguments git gets.
 */
function safeGit(words: string[]): boolean {
	if (words.some((t) => SHELL_EXPANDS.test(t))) return false;
	let i = 1;
	for (; i < words.length && words[i]!.startsWith("-"); i++) {
		if (words[i] === "-C") {
			if (++i >= words.length) return false;
		} else if (words[i] !== "--no-pager" && words[i] !== "-P") return false;
	}
	const sub = words[i] ?? "";
	const rest = words.slice(i + 1);
	if (sub === "fetch") return !rest.some((t) => t.includes(":"));
	if (sub === "remote") {
		// git takes `-v` between `remote` and any subcommand (`git remote -v set-url …`).
		const verb = rest.find((t) => t !== "-v" && t !== "--verbose");
		return verb === undefined || verb === "get-url" || verb === "show";
	}
	if (sub === "branch") {
		const options = rest.filter((t) => t.startsWith("-"));
		const listing = (t: string) => BRANCH_LIST_OPTIONS.has(t) || BRANCH_LIST_MODE.has(t) || /^-[arlvi]+$/.test(t) || /^--(format|sort|contains|no-contains|merged|no-merged|points-at)=/.test(t);
		if (!options.every(listing)) return false;
		return options.length === rest.length || options.some((t) => BRANCH_LIST_MODE.has(t.split("=")[0]!) || /^-[arvi]*l/.test(t));
	}
	return SAFE_GIT.has(sub);
}

/**
 * Whether a segment may run before a landing. `raw` is the segment's words with only a subshell's opening `(` and closing
 * `)` removed, so an edge parenthesis in an argument (`<(…)`, PowerShell's `(…)`) and an empty word still count. Under
 * PowerShell, whose syntax the tokenizer doesn't read, no step is safe (user rulings after 0.38.2 review rounds 2 and 3).
 */
function isSafe(tokens: string[], verify: string[], raw: string[] = tokens, powershell = false): boolean {
	// PowerShell's quoting (`\` is no escape) may hide another statement in any step's arguments.
	if (powershell) return false;
	// `rg --pre <program>` runs that program on every file it searches.
	// A marked option (`$"--pre=…"`) is read without its mark too.
	if (tokens[0] === "rg" && tokens.some((t) => bare(t).startsWith("--pre"))) return false;
	if (READ_ONLY.has(tokens[0] ?? "")) return true;
	if (verify.some((v) => splitSegments(tokenize(v)).some((seg) => seg.length === tokens.length && seg.every((t, i) => t === tokens[i])))) return true;
	if (tokens[0] === "git") return safeGit(raw);
	return SAFE_COMMANDS.has(tokens[0] ?? "") || (tokens[0] === "gh" && ["view", "list", "checks", "status"].includes(tokens[2] ?? ""));
}

/**
 * A push without a refspec goes where git's push config sends it (`push.default`, upstream, `pushRemote`):
 * `@{push}` names that branch. Used when the command names no remote or the same one; otherwise, or when git
 * can't tell, the push keeps the current branch's name.
 */
function withDestination(l: Extract<Landing, { kind: "push" }>, where: string): Extract<Landing, { kind: "push" }> {
	if (l.refspecs.length > 0 || l.all || l.tags) return l;
	const dest = pushDestination(where);
	if (!dest || (l.remote !== undefined && l.remote !== dest.remote)) return l;
	return { ...l, remote: dest.remote, refspecs: [`HEAD:${dest.branch}`] };
}

/**
 * Where a plain `git push` sends the current branch: the remote and the branch on it. `@{push}` is a
 * remote-tracking ref, named by the fetch refspec, so when it is the upstream (`push.default=upstream`) the remote
 * and branch come from `branch.<name>.remote` and `.merge`; otherwise the branch is the current branch's own name.
 */
function pushDestination(where: string): { remote: string; branch: string } | undefined {
	const full = git(where, ["rev-parse", "--symbolic-full-name", "@{push}"]);
	const current = currentBranch(where);
	if (!full?.startsWith("refs/remotes/") || !current) return undefined;
	if (full === git(where, ["rev-parse", "--symbolic-full-name", "@{upstream}"])) {
		const remote = git(where, ["config", `branch.${current}.remote`]);
		const merge = git(where, ["config", `branch.${current}.merge`]);
		return remote && remote !== "." && merge?.startsWith("refs/heads/") ? { remote, branch: merge.slice("refs/heads/".length) } : undefined;
	}
	// Pushing to the same name: the remote is the one whose tracking refs hold `@{push}`; a remote's name may contain `/`.
	const name = full.slice("refs/remotes/".length);
	const remote = lines(git(where, ["remote"])).filter((r) => name.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
	return remote === undefined ? undefined : { remote, branch: current };
}

function landsOnBase(l: Extract<Landing, { kind: "merge" }>, dir: string): boolean {
	const where = l.dir ? follow(dir, l.dir) : dir;
	if (where === undefined) return true;
	const base = baseBranch(where);
	return base !== undefined && currentBranch(where) === base;
}

/** The refs a landing puts on the base; `undefined` for a PR/MR merge whose head isn't known locally. */
function targets(l: Exclude<Landing, { kind: "commit" }>, where: string, base: string, prBranches: string[]): Array<string | undefined> {
	const current = currentBranch(where);
	const onBase = current === base;
	if (l.kind === "merge") return l.refs;
	// A push to the branch of an open PR updates the PR, so it lands like a push to the base.
	if (l.kind === "push") return [...pushedToBase(l, base, onBase), ...prBranches.flatMap((b) => pushedToBase(l, b, current === b))];
	if (l.target !== undefined && (/^\d+$/.test(l.target) || l.target.includes("://") || /^[#!]/.test(l.target))) return [undefined];
	if (!l.merge && l.target === undefined) return ["HEAD"];
	const branch = l.target ?? currentBranch(where);
	if (!branch) return [undefined];
	// gh merges the remote head: check it, and the local branch too when it differs.
	const refs = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].filter((r) => git(where, ["rev-parse", "--verify", "--quiet", r]));
	return refs.length === 0 ? [undefined] : refs;
}

/**
 * Why a landing of `ref` isn't covered: `review` needs a (new) review, `plain` names its own remedy (a carried Yes
 * waiting for the checks), `ask` is the user's waiver, which the user confirms at the landing.
 */
interface Problem {
	kind: "review" | "plain" | "ask";
	text: string;
}

/** Under `baseChecks`: a commit not yet on the remote base lands only once every check passed on it. */
/** `missing`: what an unchecked commit gets, as for a missing review (pi asks, Claude Code refuses). */
function baseChecked(where: string, base: string, ref: string, remote: string, checks: VerifiedAt, missing: "block" | "confirm"): GuardDecision | undefined {
	const sha = git(where, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	if (!sha) return undefined;
	const tracking = `refs/remotes/${remote}/${base}`;
	if (git(where, ["rev-parse", "--verify", "--quiet", tracking]) !== undefined && isAncestor(where, sha, tracking)) return undefined;
	const verified = checks(where, sha);
	if (verified === true) return undefined;
	if (typeof verified === "object") return { action: "confirm", reason: `Review gate: can't check ${short(sha)} before it lands on the base: ${verified.cannot}.` };
	return { action: missing, reason: `Review gate: ${short(sha)} lands on the base once ${verified}: under checks: ci its review may rest on the fast checks, and CI ran on the PR, not on this commit. Run every verification command on it first.` };
}

function uncovered(where: string, projectDir: string, base: string, ref: string, remote: string, root?: string, verifiedAt?: VerifiedAt): Problem | undefined {
	const review = (text: string): Problem => ({ kind: "review", text });
	const sha = git(where, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	if (!sha) return review(`can't resolve ${ref}.`);
	// Already on the remote's base branch: nothing new lands. Only a remote-tracking ref proves that; the
	// local base branch never does, since unreviewed commits may sit on it.
	const tracking = `refs/remotes/${remote}/${base}`;
	const landed = git(where, ["rev-parse", "--verify", "--quiet", tracking]) !== undefined && isAncestor(where, sha, tracking);
	if (landed) return undefined;

	// A verdict covers exactly the commit the reviewer reviewed: anything else is a change it didn't see. In a
	// workspace the verdicts are the landing repository's.
	const reviews = readReviews(storeFor(projectDir, where, "verdicts"), root);
	const match = reviews.find((r) => r.sha === sha);
	if (!match) {
		// A rebase without conflicts keeps the change a Yes reviewed: that Yes carries over once the checks pass here.
		const carried = carry(where, projectDir, sha, reviews, anchorRef(where, remote, base), root, verifiedAt);
		if (carried === true) return undefined;
		if (carried !== undefined) return { kind: "plain", text: carried };
		// Name an earlier review only when it was of this branch (an ancestor): then the branch changed after it.
		const earlier = reviews.find((r) => isAncestor(where, r.sha, sha));
		return review(
			earlier
				? `no reviewer verdict recorded for ${short(sha)}; the last review of this branch covers ${short(earlier.sha)}, and the branch changed after it (a new commit, an amend or a rebase), so it needs a new review.`
				: `no reviewer verdict recorded for ${short(sha)}.`,
		);
	}
	// The user's waiver doesn't land by itself: the user confirms that exact commit at the landing, so a waiver
	// recorded any other way (a nested session, a scheduled prompt) can't land code unseen.
	if (match.verdict === "Waived") return { kind: "ask", text: `${short(sha)} has no reviewer Yes: the user waived its review with waive-review. Land it without a review?` };
	// "With fixes" passes only after the fixes and a re-review of them, which gives a new verdict.
	if (!passes(match.verdict)) return review(`the review of ${short(match.sha)} returned "${match.verdict}".`);
	// The reviewed range must reach the remote base, directly or through earlier rounds. Without a tracking
	// ref (no remote) the local base branch is all there is.
	const chain: Chain = { where, rounds: reviews, anchor: anchorRef(where, remote, base), memo: new Map(), ancestors: new Map(), calls: 0 };
	const anchor = chain.anchor;
	if (match.bases.some((b) => chainOk(chain, b, sha, 1))) {
		// A review chain through a waived commit carries that commit's unreviewed content: the user confirms it at the landing.
		const waived = waivedOnChain(reviews, match);
		return waived === undefined ? undefined : { kind: "ask", text: `${short(sha)} has a reviewer Yes, but its review chain passes through ${short(waived)}, whose review the user waived with waive-review. Land it?` };
	}
	if (chain.calls >= MAX_CHAIN_CALLS) return review(`the review of ${short(sha)} chains through more review rounds than the guard checks (${MAX_CHAIN_CALLS} git calls). Review the whole branch from its merge-base.`);
	const range = match.bases.length > 0 ? `${short(match.bases[0]!)}..${short(sha)}` : "no recorded range (a review from before ranges were recorded)";
	return review(`the review of ${short(sha)} does not cover the whole branch: it covers ${range}, and nothing reviewed connects it to ${anchor.replace(/^refs\/(remotes|heads)\//, "")}. Review the whole branch from its merge-base, or the commits before ${short(match.bases[0] ?? sha)}.`);
}

/** A `Waived` round the review chain from `round` passes through (any base it names, back to `MAX_CHAIN` rounds), if any. */
function waivedOnChain(rounds: ReviewRound[], round: ReviewRound): string | undefined {
	const bySha = new Map(rounds.map((r) => [r.sha, r]));
	const seen = new Set<string>();
	const todo = [...round.bases];
	while (todo.length > 0 && seen.size < MAX_CHAIN) {
		const sha = todo.pop()!;
		if (seen.has(sha)) continue;
		seen.add(sha);
		const link = bySha.get(sha);
		if (link === undefined) continue;
		if (link.verdict === "Waived") return link.sha;
		todo.push(...link.bases);
	}
	return undefined;
}

/**
 * Whether `reviewed` makes the same change on `base` that the commit with `tree` makes: its own change (from its
 * merge-base with `anchor`) applied onto `base` in a temporary index gives exactly `tree`, modes and binary files
 * included. A hunk that doesn't apply, a different result or any git error is "no". Works on any git (`merge-tree
 * --write-tree --merge-base` needs 2.40); `write-tree` leaves only unreferenced tree objects, which gc removes.
 */
function sameChange(where: string, reviewed: string, anchor: string, base: string, tree: string): boolean {
	const from = git(where, ["merge-base", reviewed, anchor]);
	if (!from) return false;
	// Bytes, not text: a file in another encoding than UTF-8 must replay as it is.
	const diff = spawnSync("git", ["-c", "core.quotePath=false", "diff", "-U3", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--ignore-submodules=none", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", from, reviewed], { cwd: where, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
	if (diff.status !== 0) return false;
	const dir = mkdtempSync(join(tmpdir(), "eng-kit-carry-"));
	try {
		const run = (args: string[], input?: Buffer) => spawnSync("git", args, { cwd: where, input, timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_INDEX_FILE: join(dir, "index") } });
		if (run(["read-tree", base]).status !== 0) return false;
		if (diff.stdout.length > 0 && run(["-c", "apply.whitespace=nowarn", "-c", "apply.ignoreWhitespace=no", "apply", "--cached"], diff.stdout).status !== 0) return false;
		const written = run(["write-tree"]);
		return written.status === 0 && written.stdout.toString().trim() === tree;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Review rounds a branch gets before the user decides on another one. */
const MAX_ROUNDS = 2;
/** Commits of a branch `branchRounds` walks from HEAD. */
const MAX_ROUND_COMMITS = 200;
/** Reviewed commits, newest first and not yet on the base, that a carry compares with the landed commit. */
const MAX_CARRY = 5;
/** Recorded rounds a carry looks through for those, landed ones included. */
const MAX_CARRY_SCAN = 50;
/** The carry's share of the hook's 10 s: past it the landing gets the ordinary review reason, never a pass. */
const CARRY_BUDGET_MS = 3000;

/**
 * The newest review of the same change as `sha` (see `sameChange`) among the last few, carried to `sha` when it is a Yes
 * that covered its whole branch, through no waived commit, and the checks passed on `sha`'s content: `true` when
 * recorded, a reason when the checks haven't passed yet, undefined when nothing can carry (the ordinary review reason).
 */
function carry(where: string, projectDir: string, sha: string, reviews: ReviewRound[], anchor: string, root: string | undefined, verifiedAt?: VerifiedAt): true | string | undefined {
	const deadline = Date.now() + CARRY_BUDGET_MS;
	const base = git(where, ["merge-base", sha, anchor]);
	const tree = git(where, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]);
	if (!base || !tree) return undefined;
	// The paths a change touches, and how: a cheap filter before a replay, equal for any rebase of the same change.
	const paths = (from: string, to: string) => git(where, ["diff", "--name-status", "--no-renames", "-z", from, to]);
	const mine = paths(base, sha);
	if (mine === undefined) return undefined;
	let compared = 0;
	for (const round of reviews.slice(0, MAX_CARRY_SCAN)) {
		if (compared >= MAX_CARRY || Date.now() > deadline) return undefined;
		if (round.sha === sha || isAncestor(where, round.sha, anchor)) continue;
		compared += 1;
		const from = git(where, ["merge-base", round.sha, anchor]);
		if (!from || paths(from, round.sha) !== mine || !sameChange(where, round.sha, anchor, base, tree)) continue;
		// The newest review of this change decides: an older Yes never overrides a later No, and a waiver stays with its commit.
		if (round.verdict !== "Yes") return undefined;
		// Only a Yes whose own range reached the base, through no waived commit, carries; the carried record covers the whole branch.
		const chain: Chain = { where, rounds: reviews, anchor, memo: new Map(), ancestors: new Map(), calls: 0 };
		if (!round.bases.some((b) => chainOk(chain, b, round.sha, 1)) || waivedOnChain(reviews, round) !== undefined) return undefined;
		const verified = verifiedAt?.(where, sha) ?? "the checks pass on it";
		if (typeof verified === "object") return undefined;
		if (verified !== true) {
			return `no reviewer verdict recorded for ${short(sha)}; it is the same change as ${short(round.sha)}, whose Yes carries over once ${verified}. No new review is needed for that.`;
		}
		const report = `Yes carried from ${short(round.sha)} (${round.sha}): the same change on a newer base, and the checks passed on its content.`;
		const recorded = recordVerdict(projectDir, sha, "Yes", { promptId: `carried-${Date.now()}`, run: "carried" }, root, { base, report });
		return typeof recorded === "string" ? `no reviewer verdict recorded for ${short(sha)}; carrying the Yes of ${short(round.sha)} failed: ${recorded}.` : true;
	}
	return undefined;
}

/**
 * What a review chain must reach: the push remote's base branch, else origin's, else any remote's. Only a
 * repository with no remote-tracking ref for the base at all anchors on the local base branch.
 */
function anchorRef(where: string, remote: string, base: string): string {
	for (const ref of [`refs/remotes/${remote}/${base}`, `refs/remotes/origin/${base}`]) {
		if (git(where, ["rev-parse", "--verify", "--quiet", ref])) return ref;
	}
	const other = lines(git(where, ["for-each-ref", "--format=%(refname)", "refs/remotes/"])).find((r) => r === `refs/remotes/${r.split("/")[2]}/${base}`);
	return other ?? `refs/heads/${base}`;
}

function lines(text: string | undefined): string[] {
	return (text ?? "").split("\n").filter(Boolean);
}

/** One coverage check: the rounds, the anchor, memoized answers and a budget of git calls. */
interface Chain {
	where: string;
	rounds: ReviewRound[];
	anchor: string;
	memo: Map<string, boolean>;
	ancestors: Map<string, boolean>;
	calls: number;
}

/**
 * Whether `base..sha` is a real range that reaches the anchor, directly or through recorded rounds (any verdict:
 * a repeat round re-checks them). A repeat round must start at the newest reviewed commit below it, so no
 * round's findings are skipped. Answers are memoized, and the git calls are budgeted: past the budget the
 * range doesn't count, so a large history can't stall the hook into its timeout.
 */
function chainOk(chain: Chain, base: string, sha: string, links: number): boolean {
	const key = `${base}..${sha}@${links}`;
	const known = chain.memo.get(key);
	if (known !== undefined) return known;
	let ok = false;
	if (links <= MAX_CHAIN && base !== sha && ancestor(chain, base, sha)) {
		if (ancestor(chain, base, chain.anchor)) ok = true;
		else {
			const round = chain.rounds.find((r) => r.sha === base);
			const inside = between(chain, base, sha);
			const skipped = inside === undefined || chain.rounds.some((r) => r.sha !== sha && inside.has(r.sha));
			ok = round !== undefined && !skipped && round.bases.some((b) => chainOk(chain, b, base, links + 1));
		}
	}
	chain.memo.set(key, ok);
	return ok;
}

/** The commits in `base..sha` (one git call), or undefined past the budget or on an error. */
function between(chain: Chain, base: string, sha: string): Set<string> | undefined {
	if (chain.calls >= MAX_CHAIN_CALLS) return undefined;
	chain.calls++;
	const out = git(chain.where, ["rev-list", `${base}..${sha}`]);
	return out === undefined ? undefined : new Set(lines(out));
}

function ancestor(chain: Chain, a: string, b: string): boolean {
	const key = `${a} ${b}`;
	const known = chain.ancestors.get(key);
	if (known !== undefined) return known;
	if (chain.calls >= MAX_CHAIN_CALLS) return false;
	chain.calls++;
	const result = isAncestor(chain.where, a, b);
	chain.ancestors.set(key, result);
	return result;
}

function isAncestor(where: string, ancestor: string, rev: string): boolean {
	return spawnSync("git", ["merge-base", "--is-ancestor", ancestor, rev], { cwd: where, timeout: 5000 }).status === 0;
}

/**
 * Where a project's review records live: keyed by the repository's git common directory (real path), so the
 * hook, a subfolder and every worktree of the repository agree. Outside a repository, by the folder itself.
 */
export function reviewsDir(projectDir: string, root?: string): string {
	return storeOf(projectDir, root) ?? join(root ?? DEFAULT_ROOT, hash(safeRealpath(resolve(projectDir))));
}

/** `reviewsDir` of a repository, resolved by `deadline`: `undefined` when git gave no answer in time. */
function repoStore(repo: string, root?: string, deadline?: number): string | undefined {
	if (deadline !== undefined && deadline - Date.now() < MIN_LOOKUP_MS) return undefined;
	return storeOf(repo, root, timeoutBefore(deadline));
}

const DEFAULT_ROOT = join(tmpdir(), "eng-kit", "reviews");

/** The store keyed by a folder's git common directory, or `undefined` when git names none (or no answer in time). */
function storeOf(folder: string, root = DEFAULT_ROOT, timeout?: number): string | undefined {
	const dir = resolve(folder);
	const common = git(dir, ["rev-parse", "--git-common-dir"], timeout);
	return common ? join(root, hash(safeRealpath(resolve(dir, common)))) : undefined;
}

function decision(action: "block" | "confirm", problem: string, options: ReviewGateOptions): GuardDecision {
	return { action, reason: `Review gate: ${problem} Run requesting-code-review on the branch and fix its findings first. Only the user can waive the gate (${options.waiver}).` };
}

function readRecord(path: string): ReviewRecord | undefined {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ReviewRecord>;
		if (typeof raw.sha !== "string" || typeof raw.at !== "number" || typeof raw.promptId !== "string" || !(String(raw.verdict) in RANK)) return undefined;
		const base = typeof raw.base === "string" ? raw.base : undefined;
		const report = typeof raw.report === "string" ? raw.report : undefined;
		return { sha: raw.sha, base, verdict: raw.verdict as Verdict, promptId: raw.promptId, at: raw.at, report };
	} catch {
		return undefined;
	}
}

/** Another local user could plant records in a shared temp folder: only trust our own. */
export function ownDir(dir: string): boolean {
	const uid = process.getuid?.();
	return uid === undefined || statSync(dir).uid === uid;
}

function prune(dir: string, now = Date.now()): void {
	for (const name of readdirSync(dir)) {
		try {
			const path = join(dir, name);
			if (now - statSync(path).mtimeMs > MAX_AGE_MS) rmSync(path, { force: true });
		} catch {
			// raced with another hook: ignore
		}
	}
}

/** A verdict that lands its commit: the reviewer's Yes, or the user's waiver. */
function passes(verdict: Verdict): boolean {
	return verdict === "Yes" || verdict === "Waived";
}

function normalize(word: string): Verdict {
	const lower = word.toLowerCase();
	return lower === "yes" ? "Yes" : lower === "no" ? "No" : lower === "with fixes" ? "With fixes" : "Inconclusive";
}

function worst(verdicts: Verdict[]): Verdict {
	return verdicts.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}

function short(sha: string): string {
	return sha.slice(0, 7);
}

function safe(id: string): string {
	return id.replace(/[^\w-]/g, "_").slice(0, 80) || "none";
}

function hash(text: string): string {
	return createHash("sha1").update(text).digest("hex");
}

export function writeAtomic(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, path);
}

function git(cwd: string, args: string[], timeout?: number): string | undefined {
	return gitRaw(cwd, args, timeout)?.trim();
}

/** git output as is. Paths are never quoted. */
function gitRaw(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): string | undefined {
	const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
	return r.status === 0 ? r.stdout : undefined;
}

/** At most this many PRs are checked after one call, so the end-of-turn budget isn't spread too thin. */
const MAX_TOUCHED = 3;

/**
 * The PR branches a shell call may have touched, for the PR feedback gate: a push, opening a PR, or answering on one
 * (`gh pr comment|review`, a writing `gh api` call on a PR or issue). `branch` is the branch pushed or named; absent
 * means the folder's current branch. Tags and branch deletions touch nothing. Not a security check: a folder the
 * guard can't follow falls back to `cwd`, where at worst no PR is found.
 */
export function touchedPrs(command: string, cwd: string): Array<{ dir: string; branch?: string }> {
	const found = new Map<string, { dir: string; branch?: string }>();
	const add = (dir: string, branch?: string) => {
		const key = `${dir}\0${branch ?? ""}`;
		if (!found.has(key) && found.size < MAX_TOUCHED) found.set(key, branch === undefined ? { dir } : { dir, branch });
	};
	const shell = new Subshells(cwd, command);
	for (const { raw, alone, before } of segmentsOf(tokenize(stripRedirects(command)))) {
		shell.enter(raw, before);
		const dir = shell.dir ?? cwd;
		if (shell.move(raw, alone, before) !== undefined) continue;
		const tokens = raw.map((t) => t.replace(/^\(+|\)+$/g, "")).filter(Boolean);
		for (const l of allLandings(tokens)) {
			if (l.kind === "pr" && !l.merge && !l.repo) add(dir, l.target?.replace(/^[^:]+:/, ""));
			if (l.kind !== "push") continue;
			const where = l.dir ? resolve(dir, l.dir) : dir;
			if (l.refspecs.length === 0) {
				if (!l.tags) add(where);
				continue;
			}
			for (const spec of l.refspecs) {
				const [src, dst = src] = spec.replace(/^\+/, "").split(":") as [string, string?];
				if (src === "" || dst.startsWith("refs/tags/")) continue;
				const branch = dst.replace(/^refs\/heads\//, "");
				if (branch === "HEAD" || branch === "") add(where);
				else if (!branch.startsWith("refs/")) add(where, branch);
			}
		}
		if (answersPr(tokens.map(unwrapToken), command)) add(dir);
	}
	return [...found.values()];
}

/** `gh pr comment|review`, or a writing `gh api` call on a PR's or issue's path. */
function answersPr(words: string[], command: string): boolean {
	const at = words.findIndex((w) => commandName(w) === "gh");
	if (at === -1) return false;
	const args = words.slice(at + 1).map(bare).filter((w) => !w.startsWith("-"));
	if (args[0] === "pr") return args[1] === "comment" || args[1] === "review";
	return args.includes("api") && words.slice(at + 1).some((w) => /(^|\/)(pulls|issues)\/\d+/.test(w)) && apiWrite(words, at, command);
}
