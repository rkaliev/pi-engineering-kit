import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** CI configuration files the kit knows how to read, relative to the project root. */
const CI_FILES = [".gitlab-ci.yml", "Jenkinsfile", "bitbucket-pipelines.yml", "azure-pipelines.yml", ".circleci/config.yml"];
const CI_DIRS = [".github/workflows"];

export interface CiCoverage {
	/** CI config files found, project-relative. */
	files: string[];
	/** Verification commands that no CI file runs. */
	missing: string[];
	/** A CI file has the `working-docs` job from the ci-quality-gates templates. */
	workDocsCheck: boolean;
	/** A CI file runs the kit's `test-hygiene` script. */
	hygieneCheck: boolean;
}

/** The CI job that fails when task files reach the base branch, found by its YAML key. */
export const WORK_DOCS_MARKER = "working-docs:";

/** The kit's test-hygiene script, as CI runs it. */
export const HYGIENE_MARKER = "test-hygiene.mts";

export function findCiFiles(cwd: string): string[] {
	const files = CI_FILES.filter((f) => existsSync(join(cwd, f)));
	for (const dir of CI_DIRS) {
		try {
			for (const name of readdirSync(join(cwd, dir))) if (/\.ya?ml$/.test(name)) files.push(`${dir}/${name}`);
		} catch {
			// no such directory
		}
	}
	return files.sort();
}

/**
 * The CI files that run on pull or merge requests: a GitHub workflow whose top-level `on:` names `pull_request` or
 * `pull_request_target` (inline, as a list item or as a key), a `.gitlab-ci.yml` that names `merge_request_event` or
 * `merge_requests`. Read as text without a YAML parser, comments dropped.
 */
export function prTriggered(cwd: string): string[] {
	return findCiFiles(cwd).filter((file) => {
		let text: string;
		try {
			text = readFileSync(join(cwd, file), "utf8");
		} catch {
			return false;
		}
		const lines = text
			.split(/\r?\n/)
			.map((l) => l.replace(/(^|\s)#.*$/, ""))
			.filter((l) => l.trim() !== "");
		if (file.startsWith(".github/workflows/")) return workflowOnPr(lines);
		if (file === ".gitlab-ci.yml") return lines.some((l) => /\bmerge_request_event\b|\bmerge_requests\b/.test(l));
		return false;
	});
}

const ON_KEY = /^["']?on["']?\s*:/;

/** Whether a workflow's `on:` (inline, or its block's first level) names a pull request event. */
function workflowOnPr(lines: string[]): boolean {
	const at = lines.findIndex((l) => ON_KEY.test(l));
	if (at < 0) return false;
	const inline = lines[at]!.replace(ON_KEY, "");
	if (inline.trim() !== "") return /\bpull_request(_target)?\b/.test(inline);
	let indent: number | undefined;
	for (const line of lines.slice(at + 1)) {
		const lead = line.length - line.trimStart().length;
		// The next top-level key ends the block.
		if (lead === 0) break;
		indent ??= lead;
		if (lead === indent && /^(-\s*)?["']?pull_request(_target)?["']?\s*(:|$)/.test(line.trimStart())) return true;
	}
	return false;
}

/** A parsed `turbo run` invocation: its task list and whether any flag narrows or changes what it runs. */
interface TurboRun {
	tasks: string[];
	/** A flag other than the output/performance ones that leave the task set alone. */
	narrowing: boolean;
}

/** Flags that don't change which tasks run; `true` when the flag takes a value. */
const HARMLESS_TURBO_FLAGS: Record<string, boolean> = {
	"--affected": false,
	"--continue": false,
	"--summarize": false,
	"--cache-dir": true,
	"--concurrency": true,
	"--output-logs": true,
	"--ui": true,
	"--log-order": true,
	"--no-daemon": false,
	"--token": true,
	"--team": true,
	"--env-mode": true,
	"--cache": true,
	"--force": false,
};

/** Parse `[<exec>] turbo run <tasks…> [flags]`; null when the command is not a turbo run. */
function parseTurboRun(command: string): TurboRun | null {
	const m = /(?:^|\s)turbo run((?:\s+\S+)*)\s*$/.exec(command);
	if (!m) return null;
	const words = m[1].split(/\s+/).filter(Boolean);
	const firstFlag = words.findIndex((w) => w.startsWith("-"));
	const tasks = firstFlag === -1 ? words : words.slice(0, firstFlag);
	let narrowing = false;
	for (let i = firstFlag === -1 ? words.length : firstFlag; i < words.length; i++) {
		const [flag, inline] = words[i].split(/=(.*)/s);
		if (!Object.hasOwn(HARMLESS_TURBO_FLAGS, flag)) {
			narrowing = true;
			break;
		}
		// `--cache-dir .turbo`: the value is the next word unless it is given inline
		if (HARMLESS_TURBO_FLAGS[flag] && inline === undefined && words[i + 1] !== undefined && !words[i + 1].startsWith("-")) i++;
	}
	return { tasks, narrowing };
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** The tasks of a verify command of the form `<exec> turbo run <tasks>` (no flags), else null. */
function verifyTurboTasks(command: string): string[] | null {
	// a chain (`a && turbo run test`) or pipe is matched as text: its turbo part alone is not the whole command
	if (/&&|\|\||;|\|/.test(command)) return null;
	const parsed = parseTurboRun(collapse(command));
	// a verify command with flags of its own is matched as text instead
	return parsed && !/\bturbo run\b.*\s-/.test(command) && parsed.tasks.length > 0 ? parsed.tasks : null;
}

/** Which verification commands the project's CI doesn't run (text match, whitespace-normalized; turbo runs by task set). */
export function ciCoverage(cwd: string, commands: string[]): CiCoverage {
	const files = findCiFiles(cwd);
	// kit-init adds `--no` / `--no-install` so verification never downloads a tool; CI text may lack them.
	const norm = (s: string) =>
		s
			.replace(/\s+/g, " ")
			.replace(/\bnpx --no(?:-install)?(?![\w-])/g, "npx")
			.replace(/\bbunx --no-install\b/g, "bunx");
	const raw = files.map((f) => readFileSync(join(cwd, f), "utf8")).join("\n");
	const text = norm(raw);
	// Split before whitespace is collapsed, so a newline separates commands as `&&` does.
	// A GitHub expression (`${{ secrets.X }}`) is one word, whatever it holds.
	const turboRuns = raw
		.replace(/\$\{\{.*?\}\}/gs, (m) => m.replace(/\s+/g, ""))
		.split(/\r?\n|&&|\|\||;/)
		.map((c) => parseTurboRun(collapse(c).replace(/["']+$/, "")))
		.filter((t): t is TurboRun => t !== null && !t.narrowing);
	const covered = (c: string) => {
		const tasks = verifyTurboTasks(c);
		return tasks ? turboRuns.some((t) => tasks.every((x) => t.tasks.includes(x))) : text.includes(norm(c).trim());
	};
	return {
		files,
		missing: files.length === 0 ? [...commands] : commands.filter((c) => !covered(c)),
		workDocsCheck: text.includes(WORK_DOCS_MARKER),
		hygieneCheck: text.includes(HYGIENE_MARKER),
	};
}

/** `glab ci status … --live`, the pipeline watch git-workflow names for GitLab. */
const GLAB_WATCH = /\bglab\s+ci\s+status\b[^\n;&|]*\s--live\b/;

/** A folder's git top folder, or undefined outside git. */
function topOf(dir: string): string | undefined {
	const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000 });
	return r.status === 0 ? r.stdout.trim() : undefined;
}

/**
 * The repositories (top folders) whose pipeline a prompt watched after its last push there, once a shell call ran: a
 * push (`touched`, lib/reviews.ts `touchedPrs`) forgets its repository, and `glab ci status --live` run in a repository
 * (from its folder, or after a leading `cd <dir> &&`) records it. `undefined` when the call changes nothing.
 */
export function mrWatchedAfter(shell: string, cwd: string, touched: Array<{ dir: string }>, watched: string[]): string[] | undefined {
	const pushed = new Set(touched.map((t) => topOf(t.dir)).filter((d): d is string => d !== undefined));
	const lead = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&/.exec(shell);
	const seen = GLAB_WATCH.test(shell) ? topOf(lead ? resolve(cwd, lead[1]!.replace(/^["']|["']$/g, "")) : cwd) : undefined;
	if (pushed.size === 0 && seen === undefined) return undefined;
	const kept = watched.filter((d) => !pushed.has(d));
	return seen === undefined || kept.includes(seen) ? kept : [...kept, seen];
}

/** The repository's base branch: what `origin/HEAD` names, else `main` or `master` when one exists. */
function baseOf(top: string): string | undefined {
	const head = spawnSync("git", ["-C", top, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf8", timeout: 5000 });
	if (head.status === 0) return head.stdout.trim().replace(/^origin\//, "");
	for (const name of ["main", "master"]) {
		if (spawnSync("git", ["-C", top, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { timeout: 5000 }).status === 0) return name;
	}
	return undefined;
}

/**
 * The branches other than the base a prompt pushed in a GitLab repository (its `origin` isn't on GitHub, and it has a
 * `.gitlab-ci.yml`), with no pipeline watch after the push (`watched`).
 */
export function gitlabUnwatched(touched: Array<{ dir: string; branch?: string }>, watched: string[]): Array<{ dir: string; branch?: string }> {
	return touched.flatMap((t) => {
		const top = topOf(t.dir);
		if (top === undefined || watched.includes(top)) return [];
		const remote = spawnSync("git", ["-C", top, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 5000 });
		if (remote.status === 0 && /github\.com/i.test(remote.stdout)) return [];
		// Any pipeline counts (user decision 2026-12-01): branch pipelines show on the merge request too. A push to the base
		// is the base's own business.
		// A push that names no branch sends the checkout's own.
		const branch = t.branch ?? (spawnSync("git", ["-C", top, "branch", "--show-current"], { encoding: "utf8", timeout: 5000 }).stdout ?? "").trim();
		if (!existsSync(join(top, ".gitlab-ci.yml")) || (branch !== "" && branch === baseOf(top))) return [];
		return [{ dir: top, branch: t.branch }];
	});
}
