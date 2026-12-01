/**
 * What changed in the project's files, whatever wrote them: the verify gate compares fingerprints of the git
 * working tree before and after a shell command, and falls back to the command's text outside git.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, type Dirent, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { globToRegExp, isIgnored, resolveIgnore } from "./commands.ts";
import { ignoredFolder, projectRepos } from "./repos.ts";
import { commandName, splitSegments, tokenize } from "./patterns.ts";
import { blankQuoted, heredocs, MOVES, reachable, safeRealpath, stripRedirects, writes } from "./shell.ts";

const GIT_TIMEOUT_MS = 3000;
/** More listed paths than this and the session falls back to the command text. */
export const MAX_ENTRIES = 5000;

/** A fingerprint of the working tree: the commit checked out, and each listed file's content identity. */
export interface Tree {
	/** `HEAD`, or `""` before the first commit. */
	head: string;
	/** Project-relative path → `"<size> <mtimeMs>"`, or `"deleted"`. */
	files: Record<string, string>;
	/** In a workspace: each repository folder's `HEAD`, or `""` before its first commit. */
	heads?: Record<string, string>;
	/**
	 * In a workspace: the parts not fingerprinted in this call, sorted: a repository folder, `""` for the files outside
	 * the repositories, or a symlink the walk met that leads out of the project or to a folder. A part fingerprinted
	 * before keeps the paths it listed and its HEAD (see `treeFingerprint`).
	 */
	blind?: string[];
	/** In a workspace: the blind parts never fingerprinted, so with no entries to compare (a subset of `blind`). */
	unseen?: string[];
	/** In a workspace: the parts that ran out of their share of the time in this call (a subset of `blind`). */
	late?: string[];
	/** In a workspace: the blind parts that are symlinks the walk met (a subset of `blind`). */
	links?: string[];
}

const MAX_BUFFER = 16 * 1024 * 1024;
/** How long one workspace fingerprint may take, all repositories and the walk together. */
export const WORKSPACE_BUDGET_MS = 2000;

function git(projectDir: string, args: string[], timeout = GIT_TIMEOUT_MS): string {
	return execFileSync("git", ["--no-optional-locks", ...args], {
		cwd: projectDir,
		encoding: "utf8",
		timeout,
		maxBuffer: MAX_BUFFER,
		stdio: ["ignore", "pipe", "ignore"],
	});
}

/**
 * Files a workspace's own walk never counts, whatever `ignore` says: what the OS, an editor, a dependency install or a
 * local tool writes on its own. Inside a repository, git's ignore rules do this.
 */
const WALK_EXCLUDES = ["**/.DS_Store", "**/Thumbs.db", ".claude/settings.local.json", ".claude/*.lock", ".pi/git/**", ".pi/npm/**", "**/.idea/**", "**/.vscode/**", "**/node_modules/**"];

/**
 * The files `git status` lists under `projectDir` (changed, new or deleted), by content identity only, so staging or
 * committing them is not a change; gitignored files and paths matching `ignore` are left out. `undefined` outside git,
 * on an error, after the timeout or over `MAX_ENTRIES` paths, so the caller can fall back to the command's text.
 * `why.slow` says the repository is too big or slow to fingerprint (a timeout or the cap), as opposed to not being a
 * repository (yet).
 *
 * A folder outside git that holds repositories (a workspace, see `projectRepos`) gets each repository's entries under
 * its folder, matched against its own ignore globs by the path inside it and against `ignore` by the workspace path,
 * and every file outside them, against `ignore`. Each part has an equal share of the time left before
 * `limits.deadline`. A part over the limit, failing, out of its share, named in `limits.skip`, or a symlink the walk
 * meets that leads out of the project or to a folder is listed in `blind`. A part fingerprinted in `limits.previous`
 * keeps the paths it listed there and its HEAD: their identity is read again, except for a part in `limits.skip`,
 * which keeps the stored one. One over the limit, or out of its share in this call and in `previous` too, is added to
 * `why.slowParts`, for the caller to skip for the session.
 */
export function treeFingerprint(projectDir: string, ignore: string[], why: { slow?: boolean; slowParts?: string[] } = {}, limits: { deadline?: number; maxEntries?: number; skip?: string[]; previous?: Tree } = {}): Tree | undefined {
	const maxEntries = limits.maxEntries ?? MAX_ENTRIES;
	try {
		const tree = repoTree(projectDir, "", ignore, ignore, maxEntries, Number.POSITIVE_INFINITY);
		if (tree === "cap") why.slow = true;
		return tree === "cap" ? undefined : tree;
	} catch (err) {
		if (timedOut(err)) {
			why.slow = true;
			return undefined;
		}
	}
	const { kind, repos } = projectRepos(projectDir, ignore);
	if (kind !== "workspace") return undefined;
	const deadline = limits.deadline ?? Date.now() + WORKSPACE_BUDGET_MS;
	const skip = new Set(limits.skip ?? []);
	const previous = limits.previous?.heads !== undefined ? limits.previous : undefined;
	const files: Record<string, string> = {};
	const heads: Record<string, string> = {};
	const blind: string[] = [...skip].filter((part) => part === "" || repos.includes(part));
	const late: string[] = [];
	const links: string[] = [];
	const remember = (part: string) => (why.slowParts = [...(why.slowParts ?? []), part]);
	const missed = (part: string, outcome: "cap" | "late" | "fail") => {
		blind.push(part);
		if (outcome === "late") late.push(part);
		if (outcome === "cap" || (outcome === "late" && previous?.late?.includes(part))) remember(part);
	};
	// Each part gets an equal share of the time left, so one slow repository can't starve the others.
	const parts = [...repos.filter((r) => !skip.has(r)), ...(skip.has("") ? [] : [""])];
	parts.forEach((part, i) => {
		const share = Date.now() + (deadline - Date.now()) / (parts.length - i);
		if (part === "") {
			const outside = walkOutside(projectDir, repos, [...ignore, ...WALK_EXCLUDES], maxEntries, share);
			if (typeof outside === "string") return missed("", outside);
			Object.assign(files, outside.files);
			blind.push(...outside.links);
			links.push(...outside.links);
			return;
		}
		let tree: Tree | "cap" | "late" | "fail";
		try {
			tree = share > Date.now() ? repoTree(join(projectDir, part), `${part}/`, ignore, resolveIgnore(join(projectDir, part)), maxEntries, share) : "late";
		} catch (err) {
			tree = timedOut(err) ? "late" : "fail";
		}
		if (typeof tree === "string") return missed(part, tree);
		Object.assign(files, tree.files);
		heads[part] = tree.head;
	});
	// A blind part keeps the paths it listed, so the next comparison measures from a real baseline without noise.
	const unseen: string[] = [];
	const parts2 = [...repos, ...outsideParts(repos, blind)];
	for (const part of blind) {
		if (part !== "" && !repos.includes(part)) continue;
		const had = previous !== undefined && !(previous.unseen ?? []).includes(part) && (part === "" || previous.heads![part] !== undefined);
		if (!had) {
			unseen.push(part);
			continue;
		}
		// The paths are carried. A part blind in this call has their identity read now, so a change to a listed file
		// still counts; a part remembered for the session keeps the stored one and costs no I/O.
		for (const [path, id] of Object.entries(previous!.files)) {
			if (partOf(path, parts2) === part) files[path] = skip.has(part) ? id : identity(join(projectDir, path));
		}
		if (part !== "") heads[part] = previous!.heads![part]!;
	}
	return { head: "", files, heads, blind: blind.sort(), unseen: unseen.sort(), late: late.sort(), links: links.sort() };
}

/** The non-repository parts named in `blind` (folder symlinks); `""` is always one. */
function outsideParts(repos: string[], blind: string[]): string[] {
	return blind.filter((p) => p !== "" && !repos.includes(p));
}

/** The part a workspace path belongs to: the longest part folder it is in, or `""` for none. */
function partOf(path: string, parts: string[]): string {
	return parts.filter((r) => r !== "" && (path === r || path.startsWith(`${r}/`))).sort((x, y) => y.length - x.length)[0] ?? "";
}

function timedOut(err: unknown): boolean {
	return (err as { code?: string }).code === "ETIMEDOUT" || (err as { signal?: string }).signal === "SIGTERM";
}

/** The time a git call may take before `deadline`, at most the usual timeout; throws a timeout once it has passed. */
function timeLeft(deadline: number): number {
	const left = Math.floor(Math.min(GIT_TIMEOUT_MS, deadline - Date.now()));
	if (left <= 0) throw Object.assign(new Error("out of time"), { code: "ETIMEDOUT" });
	return left;
}

/**
 * One repository's listed files, each path prefixed with `label` (its folder in a workspace), left out when `ignore`
 * matches that path or `own` matches the path inside the repository; throws outside git. In a workspace a HEAD read
 * that runs out of time throws too, so the repository is blind rather than taken for one without commits.
 */
function repoTree(dir: string, label: string, ignore: string[], own: string[], maxEntries: number, deadline: number): Tree | "cap" {
	const prefix = git(dir, ["rev-parse", "--show-prefix"], timeLeft(deadline)).trim();
	const records = git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], timeLeft(deadline)).split("\0");
	if (records.length > maxEntries + 1) return "cap";
	const files: Record<string, string> = {};
	const add = (repoPath: string) => {
		if (!repoPath.startsWith(prefix)) return;
		const path = repoPath.slice(prefix.length);
		if (!isIgnored(label + path, ignore) && !isIgnored(path, own)) files[label + path] = identity(join(dir, path));
	};
	for (let i = 0; i < records.length; i++) {
		const record = records[i]!;
		if (record.length < 4) continue;
		add(record.slice(3));
		// A rename or copy (in either column) is followed by its source path: both count.
		if (/[RC]/.test(record.slice(0, 2))) add(records[++i] ?? "");
	}
	let head = "";
	try {
		head = git(dir, ["rev-parse", "--verify", "-q", "HEAD"], timeLeft(deadline)).trim();
	} catch (err) {
		if (label !== "" && timedOut(err)) throw err;
		// no commit yet
	}
	return { head, files };
}

/**
 * Every file of a workspace outside its repositories, by content identity, without `.git` or ignored paths. A symlink
 * to a file inside the project counts by that file; one to a folder, or one that leads out of the project, is not
 * followed but returned in `links`. `"cap"` over `maxEntries` files, `"late"` past the deadline.
 */
function walkOutside(projectDir: string, repos: string[], ignore: string[], maxEntries: number, deadline: number): { files: Record<string, string>; links: string[] } | "cap" | "late" {
	const files: Record<string, string> = {};
	const links: string[] = [];
	let count = 0;
	const pending = [""];
	while (pending.length > 0) {
		if (Date.now() > deadline) return "late";
		const rel = pending.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(join(projectDir, rel), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.name === ".git" || (rel === "" && repos.includes(entry.name))) continue;
			// A symlink is followed only while every hop stays in the project: a target elsewhere may be a mount that
			// hangs on stat.
			const link = entry.isSymbolicLink() ? targetInside(projectDir, join(projectDir, path)) : undefined;
			if (link === null) {
				if (!isIgnored(path, ignore) && !ignoredFolder(path, ignore)) links.push(path);
				continue;
			}
			const folder = entry.isDirectory() || (link !== undefined && isFolder(link));
			if (folder) {
				if (ignoredFolder(path, ignore)) continue;
				if (entry.isSymbolicLink()) links.push(path);
				else pending.push(path);
			} else if ((entry.isFile() || entry.isSymbolicLink()) && !isIgnored(path, ignore)) {
				if (++count > maxEntries) return "cap";
				files[path] = identity(join(projectDir, path));
			}
		}
	}
	return { files, links };
}

/**
 * Where a symlink leads when every hop, and every symlinked folder on the way, stays inside the project; `null` when
 * one leaves it, can't be read or the chain is too long. Only `lstat` and `readlink` run, never a stat of the target.
 */
function targetInside(projectDir: string, link: string): string | null {
	const root = resolve(projectDir);
	let path = link;
	for (let hops = 0; hops < 16; hops++) {
		// The first component on the way that is a symlink, if any.
		const rel = relative(root, path);
		if (rel.startsWith("..") || isAbsolute(rel)) return null;
		const parts = rel.split(/[\\/]/);
		let next: string | undefined;
		for (let i = 1; i <= parts.length; i++) {
			const at = join(root, ...parts.slice(0, i));
			let isLink: boolean;
			try {
				isLink = lstatSync(at).isSymbolicLink();
			} catch {
				return path; // a dangling path: nothing further to follow
			}
			if (!isLink) continue;
			let text: string;
			try {
				text = readlinkSync(at);
			} catch {
				return null;
			}
			// `sub/../x` climbs after `sub`, which may itself be a symlink the text hides: don't fold it lexically.
			const steps = text.split(/[\\/]/).filter((step) => step !== "" && step !== ".");
			if (steps.some((step, k) => step === ".." && steps.slice(0, k).some((before) => before !== ".."))) return null;
			next = join(resolve(dirname(at), text), ...parts.slice(i));
			break;
		}
		if (next === undefined) return path;
		path = next;
	}
	return null;
}

function isFolder(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** How long one content key may take, git and hashing together. */
export const KEY_BUDGET_MS = 2000;
/** More paths than this and `keyCoversAll` reads the whole index instead of naming them. */
const PATHSPEC_LIMIT = 100;
/** Past this much listed file content, a tree gets no content key. */
export const KEY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Whether `contentKey` reads the content of `label` (a project-relative path): git lists it, or it is a tracked file git
 * shows as clean, whose HEAD blob is in the key. Not a gitignored or unknown path, a folder, nor one marked
 * assume-unchanged or skip-worktree (git doesn't see its edits); `false` on any error or past `deadline`.
 */
export function keyCovers(projectDir: string, tree: Tree, label: string, deadline?: number): boolean {
	return keyCoversAll(projectDir, tree, [label], deadline);
}

/**
 * `keyCovers` for every one of `labels`, with one `git ls-files` per repository (the whole index past `PATHSPEC_LIMIT`
 * paths, so a large commit never meets a command-line limit). With `gone`, for paths that left git's listing, one gone
 * from disk is covered when git has no entry for it either (deleted and committed, or an untracked file removed); a
 * hidden file deleted unseen still has one. Without it a missing path is never covered.
 */
export function keyCoversAll(projectDir: string, tree: Tree, labels: string[], deadline = Date.now() + KEY_BUDGET_MS, gone = false): boolean {
	const byRepo = new Map<string, string[]>();
	for (const label of labels) {
		if (Object.hasOwn(tree.files, label)) continue;
		const repo = tree.heads === undefined ? "" : Object.keys(tree.heads).find((r) => label.startsWith(`${r}/`));
		if (repo === undefined) return false;
		byRepo.set(repo, [...(byRepo.get(repo) ?? []), repo === "" ? label : label.slice(repo.length + 1)]);
	}
	try {
		for (const [repo, paths] of byRepo) {
			const tags = new Map<string, string>();
			const pathspecs = paths.length > PATHSPEC_LIMIT ? [] : ["--", ...paths];
			for (const record of git(join(projectDir, repo), ["--literal-pathspecs", "ls-files", "-v", "-z", ...pathspecs], timeLeft(deadline)).split("\0")) {
				if (record.length > 2) tags.set(record.slice(2), record.slice(0, 2));
			}
			if (!paths.every((path) => (existsSync(join(projectDir, repo, path)) ? tags.get(path) === "H " : gone && !tags.has(path)))) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** Whether a repository's `core.fileMode` is false; unset is true, as in git. A timeout throws, so no key is taken. */
function fileModeOff(dir: string, deadline: number): boolean {
	try {
		return git(dir, ["config", "--bool", "core.fileMode"], timeLeft(deadline)).trim() === "false";
	} catch (err) {
		if (timedOut(err)) throw err;
		return false;
	}
}

/**
 * Whether `sha` (at least 7 hex digits) is the HEAD of the fingerprinted tree, or of one of its workspace repositories, with
 * nothing listed in that repository: the commit then holds exactly the content the working tree does there.
 */
/**
 * The tree to key for commit `sha` of the repository at `repo` (a folder of the project, `""` for the project itself):
 * that commit's files in place of the repository's working state, and in a workspace everything else as `fresh` holds
 * it. Its content key equals a verified key exactly when the checks passed on that content, wherever HEAD is.
 * Undefined when the repository isn't one `fresh` covers or isn't fingerprinted in it.
 */
export function commitTree(fresh: Tree | undefined, repo: string, sha: string): Tree | undefined {
	if (fresh?.heads === undefined) return repo === "" ? { head: sha, files: {} } : undefined;
	if (!Object.hasOwn(fresh.heads, repo) || (fresh.blind ?? []).includes(repo)) return undefined;
	const files = Object.fromEntries(Object.entries(fresh.files).filter(([path]) => !path.startsWith(`${repo}/`)));
	return { ...fresh, heads: { ...fresh.heads, [repo]: sha }, files };
}

export function cleanAt(tree: Tree, sha: string): boolean {
	if (!/^[0-9a-f]{7,64}$/i.test(sha)) return false;
	const named = (head: string) => head !== "" && head.toLowerCase().startsWith(sha.toLowerCase());
	if (tree.heads === undefined) return named(tree.head) && Object.keys(tree.files).length === 0;
	return Object.entries(tree.heads).some(([repo, head]) => named(head) && !Object.keys(tree.files).some((path) => path.startsWith(`${repo}/`)));
}

/**
 * What a fingerprinted tree holds, by content only: every file of each repository's HEAD (`git ls-tree`, under the
 * project folder) with the listed files laid over it (a deletion removes one), plus the verification `commands`. A
 * commit, a squash of the same content or a file restored after a commit keep the key; what a file holds and whether
 * it is executable are all that count. Listed files are hashed as git blobs in Node, so nothing is written into `.git`.
 * `undefined` when it can't be proven: a blind part, a listed folder (a submodule or nested repository), symlink or
 * other non-regular file, a listed file whose size or time differ from the fingerprint before or after its read (written
 * since), past `maxBytes` of listed content or `deadline`, or any error. HEAD's files that `ignore` matches (as the
 * fingerprint applies it) are left out, and the globs are part of the key.
 */
export function contentKey(projectDir: string, tree: Tree, commands: string[], limits: { deadline?: number; maxBytes?: number; ignore?: string[] } = {}): string | undefined {
	if ((tree.blind ?? []).length > 0) return undefined;
	const deadline = limits.deadline ?? Date.now() + KEY_BUDGET_MS;
	const maxBytes = limits.maxBytes ?? KEY_MAX_BYTES;
	const ignore = limits.ignore ?? [];
	try {
		const heads = tree.heads ?? { "": tree.head };
		const repos = Object.keys(heads);
		// HEAD's files are left out as the fingerprint leaves them out: by `ignore` on the project path, and in a workspace
		// by each repository's own globs on the path inside it. Compiled once: a HEAD listing can hold 100,000 files.
		const top = ignore.map(globToRegExp);
		const own = new Map(repos.filter((r) => r !== "").map((r) => [r, resolveIgnore(join(projectDir, r)).map(globToRegExp)]));
		const ignored = (repo: string, path: string) => top.some((re) => re.test(repo === "" ? path : `${repo}/${path}`)) || (own.get(repo)?.some((re) => re.test(path)) ?? false);
		// Repositories where git ignores the disk's executable bit (core.fileMode=false): a listed file takes HEAD's.
		const modeless = new Set<string>();
		const content = new Map<string, string>();
		for (const [repo, head] of Object.entries(heads)) {
			const dir = join(projectDir, repo);
			if (fileModeOff(dir, deadline)) modeless.add(repo);
			if (head === "") continue;
			const label = repo === "" ? "" : `${repo}/`;
			let count = 0;
			for (const entry of git(dir, ["ls-tree", "-r", "-z", head], timeLeft(deadline)).split("\0")) {
				if (++count % 1000 === 0 && Date.now() > deadline) return undefined;
				const tab = entry.indexOf("\t");
				if (tab < 0) continue;
				const path = entry.slice(tab + 1);
				if (ignored(repo, path)) continue;
				const [mode, type, sha] = entry.slice(0, tab).split(" ");
				content.set(label + path, type === "blob" && (mode === "100644" || mode === "100755") ? `${mode === "100755" ? "x" : "f"} ${sha}` : `${type} ${mode} ${sha}`);
			}
		}
		let bytes = 0;
		for (const [path, id] of Object.entries(tree.files)) {
			if (Date.now() > deadline) return undefined;
			const read = readListed(join(projectDir, path), id, maxBytes - bytes);
			if (read === undefined) return undefined;
			if (read === "deleted") {
				content.delete(path);
				continue;
			}
			bytes += read.size;
			const repo = tree.heads === undefined ? "" : repos.find((r) => path.startsWith(`${r}/`));
			const executable = repo !== undefined && modeless.has(repo) ? content.get(path)?.startsWith("x ") === true : read.executable;
			content.set(path, `${executable ? "x" : "f"} ${read.sha}`);
		}
		return createHash("sha256").update(JSON.stringify([commands, ignore, [...content].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))])).digest("hex");
	} catch {
		return undefined;
	}
}

/**
 * A listed file's git blob hash and owner-execute bit, `"deleted"` when it is gone as the fingerprint says, or
 * `undefined` when it isn't a regular file or its size or time differ from `id` before or after the read. Opened
 * without following a symlink and without blocking, so a FIFO or device in its place never hangs the hook.
 */
function readListed(file: string, id: string, room: number): { sha: string; executable: boolean; size: number } | "deleted" | undefined {
	let kind: ReturnType<typeof lstatSync>;
	try {
		kind = lstatSync(file);
	} catch {
		return id === "deleted" ? "deleted" : undefined;
	}
	if (!kind.isFile()) return undefined;
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
	try {
		const same = (stat: ReturnType<typeof fstatSync>) => stat.isFile() && `${stat.size} ${stat.mtimeMs}` === id;
		const before = fstatSync(fd);
		if (!same(before) || before.size > room) return undefined;
		const data = readFileSync(fd);
		if (!same(fstatSync(fd)) || data.length !== before.size) return undefined;
		const sha = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
		// git records a file as executable by its owner bit alone.
		return { sha, executable: (before.mode & 0o100) !== 0, size: data.length };
	} finally {
		closeSync(fd);
	}
}

/**
 * The project files whose content changed between two fingerprints, sorted; empty means nothing changed. A path that
 * left the list (staged and committed, or restored) counts only if its size or time now differ; when `HEAD` moved, the
 * files its commits touched that were clean before count too (an edit committed in the same command, a checkout). In
 * a workspace that holds per repository, in its folder, and a repository whose commits can't be compared before
 * `deadline` (default: the workspace budget from now) counts as its folder, `<repo>/`.
 */
export function changedPaths(before: Tree, after: Tree, projectDir: string, ignore: string[] = [], deadline?: number): string[] {
	const changed = new Set<string>();
	for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
		const now = after.files[path] ?? identity(join(projectDir, path));
		if (before.files[path] !== now) changed.add(path);
	}
	const workspace = before.heads !== undefined && after.heads !== undefined;
	const until = deadline ?? Date.now() + WORKSPACE_BUDGET_MS;
	const moved: Array<[string, string, string]> = workspace
		? Object.entries(after.heads!).flatMap(([repo, head]) => (before.heads![repo] !== undefined ? [[repo, before.heads![repo]!, head] as [string, string, string]] : []))
		: [["", before.head, after.head]];
	for (const [repo, from, to] of moved) {
		if (!from || !to || from === to) continue;
		const label = repo === "" ? "" : `${repo}/`;
		try {
			const touched = git(join(projectDir, repo), ["diff", "--name-only", "--relative", "-z", from, to, "--", "."], workspace ? timeLeft(until) : GIT_TIMEOUT_MS).split("\0");
			for (const path of touched) if (path && !(label + path in before.files) && !isIgnored(label + path, ignore)) changed.add(label + path);
		} catch (err) {
			// An unreachable commit (a rewritten history): the listed files above still count. Out of time in a
			// workspace: the commits went unread, so the repository itself counts.
			if (workspace && timedOut(err)) changed.add(label);
		}
	}
	return [...changed].sort();
}

/**
 * What a call changed: the fingerprints compared, plus the files its text writes inside a part either fingerprint is
 * blind to (a workspace repository, a symlink the walk met, or `""` for the files outside them). A part never
 * fingerprinted before has no baseline, so its listed files don't count; its text targets do. With a blind part, a
 * command that moves the shell has its targets placed from every folder it may reach. One whose moves can't be
 * followed (a variable, `chdir`, `CDPATH`, any PowerShell command) or that may bind names it doesn't show (`source`,
 * `.`, `eval` or a declaration in a command position, see `bindsAsCommand`) has every text
 * target count while a repository or the outside files are blind, and those under a symlink while only symlinks are.
 * Without both fingerprints, only its text.
 */
export function callChanges(before: Tree | undefined, now: Tree | undefined, projectDir: string, after?: { command: string; cwd: string; powershell?: boolean }): string[] {
	const { exact, guessed } = callChangesSplit(before, now, projectDir, after);
	if (guessed.length === 0) return exact;
	if (exact.length === 0) return guessed;
	return [...new Set([...exact, ...guessed])].sort();
}

/**
 * A call's changes as the verify gates count them: `ignored` paths left out, and a text target kept a guess even when the
 * fingerprint lists the same label (it may name another file); `paths` is each label once.
 */
export function trackedChanges(split: { exact: string[]; guessed: string[] }, ignored: (path: string) => boolean): { exact: string[]; guessed: string[]; paths: string[] } {
	const exact = split.exact.filter((p) => !ignored(p));
	const guessed = split.guessed.filter((p) => !ignored(p));
	return { exact, guessed, paths: [...new Set([...exact, ...guessed])] };
}

/** `callChanges`, split into what the fingerprints show (`exact`) and the targets read from the command's text (`guessed`). */
export function callChangesSplit(before: Tree | undefined, now: Tree | undefined, projectDir: string, after?: { command: string; cwd: string; powershell?: boolean }): { exact: string[]; guessed: string[] } {
	const written = (cwd = after?.cwd ?? projectDir) => (after ? shellWriteTargets(after.command, cwd, projectDir, process.env, after.powershell) : []);
	if (!before || !now) return { exact: [], guessed: written() };
	const blind = new Set([...(before.blind ?? []), ...(now.blind ?? [])]);
	if (blind.size === 0) return { exact: changedPaths(before, now, projectDir), guessed: [] };
	const parts = [...new Set([...Object.keys(before.heads ?? {}), ...Object.keys(now.heads ?? {}), ...blind])].filter((r) => r !== "");
	const unseenBefore = new Set(before.unseen ?? []);
	const paths = changedPaths(before, now, projectDir).filter((p) => !unseenBefore.has(partOf(p, parts)));
	let targets: string[] = [];
	if (after !== undefined) {
		const where = hidesPlace(after.command, after.powershell) ? placesOf(after.command, after.cwd, after.powershell) : [after.cwd];
		// Targets that can't be placed all count while a repository or the outside files are blind; with only symlinks
		// blind, those written under a symlink do.
		const links = new Set([...(before.links ?? []), ...(now.links ?? [])]);
		const wide = [...blind].some((part) => !links.has(part));
		targets =
			where === undefined
				? written().filter((p) => wide || blind.has(partOf(p, parts)))
				: [...new Set(where.flatMap((cwd) => written(cwd)))].filter((p) => blind.has(partOf(p, parts)));
	}
	return { exact: paths, guessed: [...new Set(targets)].sort() };
}

/** The folders a command's writes may start from, or `undefined` when its moves or names can't be followed. */
function placesOf(command: string, cwd: string, powershell = false): string[] | undefined {
	if (powershell || /\bcdpath\b/i.test(command) || process.env.CDPATH) return undefined;
	// Names a command may bind out of sight: `source`, `.`, `eval` or a declaration, in a command position only
	// (`npx eslint .` binds nothing), including inside a group, a subshell, a function body or a `case` arm.
	if (bindsAsCommand(heredocs(command).text)) return undefined;
	const { dirs, unknown } = reachable(command, cwd);
	return unknown ? undefined : dirs;
}

/**
 * Whether `ignore` excludes a project-relative path: by that path, or, for a file inside a workspace repository, by its
 * path inside the repository against that repository's own ignore globs, as a session in that repository matches it.
 */
export function ignoredPath(projectDir: string, rel: string, ignore: string[]): boolean {
	return ignoreFilter(projectDir, ignore)(rel);
}

/** `ignoredPath` for many paths: the workspace's repositories and their globs are read once. */
export function ignoreFilter(projectDir: string, ignore: string[]): (rel: string) => boolean {
	let repos: string[] | undefined;
	const own = new Map<string, string[]>();
	return (path) => {
		const rel = path.replaceAll("\\", "/");
		if (isIgnored(rel, ignore)) return true;
		const slash = rel.indexOf("/");
		if (slash < 0 || !existsSync(join(projectDir, rel.slice(0, slash), ".git"))) return false;
		const repo = rel.slice(0, slash);
		repos ??= ((r) => (r.kind === "workspace" ? r.repos : []))(projectRepos(projectDir, ignore));
		if (!repos.includes(repo)) return false;
		if (!own.has(repo)) own.set(repo, resolveIgnore(join(projectDir, repo)));
		return isIgnored(rel.slice(slash + 1), own.get(repo)!);
	};
}

function identity(file: string): string {
	try {
		const { size, mtimeMs } = statSync(file);
		return `${size} ${mtimeMs}`;
	} catch {
		return "deleted";
	}
}

/**
 * The project-relative files a command writes, read from its text: targets of `>`, `>>`, `>|`, `&>` and `&>>`
 * (not `/dev/null` or an fd), `tee` operands and the file of `sed -i`. Heredoc bodies and quoted text are not
 * commands. A plain redirection target has `~` and known variables expanded where that places the write (see `placed`). Only for when the working tree can't be compared: a script
 * in another language is not seen.
 */
export function shellWriteTargets(command: string, cwd: string, projectDir: string, env: NodeJS.ProcessEnv = process.env, powershell = false): string[] {
	const text = heredocs(command).text;
	const segments = splitSegments(tokenize(text));
	// Each target, and whether it may be expanded: only a redirection's plain word, in bash, in a command that neither
	// moves nor runs code the text doesn't show (a sourced file or `eval` may bind any name).
	const found: Array<[string, boolean]> = [];
	// A `case` makes every target count (see `placesOf`) but binds no name itself: its targets are still expanded.
	const moves = movesOrBinds(segments) || bindsAsCommand(text, false);
	// Operators are found where quotes are blanked out; the target is read from the same place in the real text.
	for (const m of blankQuoted(text).matchAll(/(&>>?|\d*>[>|&]?)[ \t]*/g)) {
		const rest = text.slice(m.index + m[0].length);
		const target = /^("[^"]*"|'[^']*'|[^\s;&|()<>]+)/.exec(rest)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
		if (!target || target === "/dev/null" || (m[1]!.endsWith("&") && /^(\d+|-)$/.test(target))) continue;
		const word = /^[^\s;&|()<>]*/.exec(rest)![0];
		found.push([target, !powershell && !moves && PLAIN_WORD.test(word)]);
	}
	for (const seg of segments) {
		// tee and sed run in any letter case on macOS and Windows.
		const program = seg[0] === undefined ? "" : commandName(seg[0]);
		if (program === "tee") found.push(...seg.slice(1).filter((t) => !t.startsWith("-")).map((t): [string, boolean] => [t, false]));
		if (program === "sed" && seg.some((t) => /^-i|^--in-place/.test(t)) && seg.length > 2) found.push([seg[seg.length - 1]!, false]);
	}
	const vars = knownVars(text, segments, env);
	const inside = found
		.map(([t, plain]) => (plain ? placed(t, vars, cwd, projectDir) : t))
		.filter((t): t is string => t !== undefined)
		.map((t) => relative(projectDir, resolve(cwd, t)))
		.filter((rel) => rel !== "" && !rel.startsWith("..") && !isAbsolute(rel))
		.map((rel) => rel.replaceAll("\\", "/"));
	return [...new Set(inside)];
}

/** Whether a command's text moves the shell or may bind names it doesn't show (see `hidesBinding`); in PowerShell, any move word. */
function hidesPlace(command: string, powershell = false): boolean {
	// PowerShell isn't parsed here, and a script it runs may move the caller's location: never place its targets.
	if (powershell) return true;
	const text = heredocs(command).text;
	return movesOrBinds(splitSegments(tokenize(text))) || bindsAsCommand(text);
}

function movesOrBinds(segments: string[][]): boolean {
	return segments.some((seg) => seg.some((t, i) => hidesBinding(t.replace(/^[({!]+/, ""), seg.slice(i + 1))));
}

/** Words that, as a command word, make the next word a command: reserved words and command prefixes. */
const STARTERS = new Set(["then", "do", "else", "elif", "if", "while", "until", "time", "builtin", "command", "exec", "coproc"]);
/** Prefixes whose dash options come before the command they run. */
const OPTION_PREFIXES = new Set(["time", "command", "exec", "builtin"]);
const CONTROL = new Set(["&&", "||", ";", "|", "&", "\n"]);

/**
 * Whether a command's text runs `source`, `.`, `eval` or a declaration of unseen names as a command, or a `case`,
 * whose patterns aren't read (any of its arms may). A command word comes first, after a control operator, a reserved
 * word or prefix (with its options), assignments or `function NAME`, inside an opening `(`, `{`, `$(`, `${` or
 * backtick, and after a closing one that has no opening one before it. Brackets and backticks count only outside
 * quotes and unescaped, read from the text with quoted parts and escaped characters blanked, so `rg "(A|B)" .`,
 * `grep ")" .` and `find \( …` bind nothing; a closing bracket with no opening one starts a command, which fails
 * closed. The whole text is read at once, so a `|` or `;` inside a substitution doesn't lose its brackets.
 */
function bindsAsCommand(command: string, caseBinds = true): boolean {
	const text = stripRedirects(command);
	const words = tokenize(text);
	// The same tokens with quoted text and escaped characters blanked: a bracket left there is structure, not data.
	const shapes = tokenize(blankQuoted(text).replace(/\\[^\n]/g, "\\ "));
	if (shapes.length !== words.length) return true;
	let start = true;
	let prefix: string | undefined;
	let name = false;
	// What `start` was outside each open bracket or backtick.
	const outer: Array<{ start: boolean; tick: boolean }> = [];
	// An opening bracket with nothing read since: closed at once, it is a `name()` header, and a body follows.
	let empty = false;
	const ticking = () => outer.some((o) => o.tick);
	for (const [i, token] of words.entries()) {
		if (CONTROL.has(token)) {
			start = true;
			prefix = undefined;
			name = false;
			continue;
		}
		// An escape inside quotes blanks to a different length: a bracket left in such a shape can't be placed in the word.
		if (shapes[i]!.length !== token.length && /[(){}`]/.test(shapes[i]!)) return true;
		const shape = shapes[i]!.length === token.length ? shapes[i]! : " ".repeat(token.length);
		let piece = "";
		let continued = false;
		const word = (): boolean => {
			const w = piece;
			piece = "";
			if (w === "" || continued) return false;
			empty = false;
			// A declaration's names are read up to the end of its own simple command.
			const rest = words.slice(i + 1);
			const end = rest.findIndex((t) => CONTROL.has(t));
			return consider(w, end === -1 ? rest : rest.slice(0, end));
		};
		for (let k = 0; k < shape.length; k++) {
			const c = shape[k]!;
			const opens = c === "(" || c === "{" || (c === "`" && !ticking());
			const closes = c === ")" || c === "}" || (c === "`" && ticking());
			if (!opens && !closes) {
				piece += token[k]!;
				continue;
			}
			if (word()) return true;
			if (opens) {
				outer.push({ start, tick: c === "`" });
				start = true;
				prefix = undefined;
				continued = false;
				empty = true;
				continue;
			}
			const back = outer.pop();
			// Text glued after a closing bracket continues the same word (`${PATH}:bin`), so it isn't a command.
			continued = k < shape.length - 1;
			start = back === undefined || empty ? true : back.start;
			empty = false;
		}
		if (word()) return true;
	}
	return false;

	function consider(w: string, rest: string[]): boolean {
		if (name) {
			name = false;
			return false;
		}
		if (!start) return false;
		if (prefix !== undefined && (w === "--" || w.startsWith("-"))) {
			// `command -v`/`-V` only names the command; other options keep the position.
			if (prefix === "command" && /^-[a-zA-Z]*[vV]/.test(w)) start = false;
			return false;
		}
		prefix = undefined;
		const bare = w.replace(/^!+/, "");
		if (bare === "" || /^[A-Za-z_]\w*=/.test(bare)) return false;
		if (STARTERS.has(bare)) {
			if (OPTION_PREFIXES.has(bare)) prefix = bare;
			return false;
		}
		if (bare === "function") {
			name = true;
			return false;
		}
		start = false;
		return (caseBinds && bare === "case") || (!MOVES.has(bare) && hidesBinding(bare, rest));
	}
}

/**
 * A word after which the text no longer shows where the shell is or what its names hold, wherever it stands: a move,
 * a sourced file, `eval`, or a declaration of anything but plain `NAME=v` words (`export $(…)`, `local X`).
 */
function hidesBinding(word: string, rest: string[]): boolean {
	if (MOVES.has(word) || ["source", ".", "eval"].includes(word)) return true;
	return ["export", "declare", "typeset", "local", "readonly"].includes(word) && !rest.every((w) => /^[A-Za-z_]\w*=/.test(w));
}

const NAME_REF = String.raw`\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})`;
/** A word the shell expands only as read here: `~` first, then plain path characters and `$NAME`/`${NAME}`. */
const PLAIN_WORD = new RegExp(String.raw`^(?:~(?=/|$))?(?:[\w./@+,:%=-]|${NAME_REF})+$|^~$`);

/** Environment variables a target may name. The shell sets others itself (`$_`, `$PWD`, `$OLDPWD`), or earlier calls may. */
const ENV_NAMES = ["HOME", "TMPDIR", "TMP", "TEMP"];

/**
 * Variables with one known value. A name the command writes bare anywhere but in a plain assignment (`for d`,
 * `read X`, `then X=…`, `local X=…`) is unknown; so is one assigned two values, or a value other than the environment's
 * (where the assignment doesn't run, that one does). `ENV_NAMES` keep the environment's value unless the command names
 * them bare at all; without HOME, `~` is unknown. A plain assignment is a segment of
 * `NAME=v` words, optionally after `export`; `NAME=v cmd` isn't one.
 */
function knownVars(text: string, segments: string[][], env: NodeJS.ProcessEnv): Map<string, string> {
	const assigned = new Map<string, Set<string>>();
	const count = new Map<string, number>();
	for (const seg of segments) {
		const words = seg[0] === "export" ? seg.slice(1) : seg;
		if (words.length === 0 || !words.every((w) => /^[A-Za-z_]\w*=/.test(w))) continue;
		for (const w of words) {
			const name = w.slice(0, w.indexOf("="));
			assigned.set(name, (assigned.get(name) ?? new Set()).add(w.slice(w.indexOf("=") + 1)));
			count.set(name, (count.get(name) ?? 0) + 1);
		}
	}
	const bare = (name: string) => text.match(new RegExp(String.raw`(?<![\w$])(?<!\$\{)${name}(?!\w)`, "g"))?.length ?? 0;
	const vars = new Map<string, string>();
	for (const name of ENV_NAMES) {
		const value = env[name];
		if (value && bare(name) === 0) vars.set(name, value);
	}
	for (const [name, values] of assigned) {
		const [value] = [...values];
		if (values.size === 1 && bare(name) === count.get(name) && !ENV_NAMES.includes(name) && (env[name] ?? value) === value) vars.set(name, value!);
	}
	return vars;
}

/**
 * Where a plain target lands: with `~` and known variables expanded (once: a value's own `$` stays), the expanded
 * path when it is inside the project; otherwise, unchanged, or with a part still unknown, the target as written,
 * which counts as before. It is dropped (undefined) only when the expanded path, or the folder written before its
 * unknown part, is neither inside the project nor above it, by its literal and its real path.
 */
function placed(target: string, vars: Map<string, string>, cwd: string, projectDir: string): string | undefined {
	const home = vars.get("HOME");
	const known = (home === undefined ? target : target.replace(/^~(?=\/|$)/, home)).replace(
		/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
		// Only before `/` or the end: a name the assignment didn't set is empty, and `$OUT.log` would then be `.log` here.
		(whole, braced: string | undefined, bare: string | undefined, at: number, word: string) =>
			/^(\/|$)/.test(word.slice(at + whole.length)) ? (vars.get(braced ?? bare!) ?? whole) : whole,
	);
	if (known === target) return target;
	const cut = known.search(/[$`]/);
	const path = cut === -1 ? known : known.slice(0, known.lastIndexOf("/", cut) + 1);
	// A path rooted another way than the project (`/c/…` from Git Bash for `C:\…`) can't be placed.
	if (!isAbsolute(path) || DRIVE.test(path) !== DRIVE.test(projectDir)) return within(resolve(projectDir), resolve(cwd, known)) ? known : target;
	const literal = resolve(cwd, path);
	const project = resolve(projectDir);
	if (cut === -1 && within(project, literal)) return known;
	return apart(literal, project) && apart(realPath(literal), realPath(project)) ? undefined : target;
}

const DRIVE = /^[A-Za-z]:[\\/]/;

/** Whether `path` is `dir` or inside it. */
function within(dir: string, path: string): boolean {
	const rel = relative(dir, path);
	return !rel.startsWith("..") && !isAbsolute(rel);
}

/** Neither inside the other. */
function apart(a: string, b: string): boolean {
	return !within(a, b) && !within(b, a);
}

/** The real path of the longest part that exists, with the rest appended. */
function realPath(path: string): string {
	let head = path;
	let tail = "";
	while (!existsSync(head) && dirname(head) !== head) {
		tail = tail ? join(basename(head), tail) : basename(head);
		head = dirname(head);
	}
	return tail ? join(safeRealpath(head), tail) : safeRealpath(head);
}

const SEPARATORS = new Set(["&&", "||", ";", "|", "|&", "&", "\n"]);

/**
 * A command that does nothing but verify, so its own writes (a formatter, `lint --fix`) stay off the count for the checks it
 * ran (the gates owe them to the checks that didn't run): no writing
 * redirection, and outside heredoc bodies only checks (`commands` exactly, or a call `isScript` accepts) joined by
 * `&&`, where a call `isScript` accepts may be piped into `tail`, `head` or `grep` (it records its own result; a check
 * piped elsewhere would hide its exit code).
 */
export function verificationOnly(shell: string, commands: string[], isScript: (words: string[]) => boolean = () => false): boolean {
	const text = heredocs(shell).text;
	if (writes(text)) return false;
	const wanted = commands.map((c) => tokenize(stripRedirects(c)));
	const isCheck = (words: string[]) => wanted.some((w) => w.length === words.length && w.every((t, i) => t === words[i]));
	let words: string[] = [];
	let joinedBy = "";
	const segments: Array<{ words: string[]; joinedBy: string }> = [];
	for (const token of [...tokenize(stripRedirects(text)), ";"]) {
		if (!SEPARATORS.has(token)) words.push(token);
		else if (words.length > 0) {
			segments.push({ words, joinedBy });
			words = [];
			joinedBy = token;
		}
	}
	let headIsScript = false;
	let piped = false;
	return (
		segments.length > 0 &&
		segments.every((seg, i) => {
			if (seg.joinedBy === "|") {
				piped = true;
				return headIsScript && ["tail", "head", "grep"].includes(seg.words[0] ?? "");
			}
			// After a pipeline, `&&` would follow the reader's exit code, not the check's.
			if (i > 0 && (seg.joinedBy !== "&&" || piped)) return false;
			headIsScript = isScript(seg.words);
			return headIsScript || isCheck(seg.words);
		})
	);
}
