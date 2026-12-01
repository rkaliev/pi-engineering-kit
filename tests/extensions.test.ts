import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, beforeEach } from "node:test";
import { slowGit } from "./slow-git.ts";
import bootstrap, { BOOTSTRAP_MARKER } from "../extensions/bootstrap.ts";
import { readReports, readReviews, recordVerdict, reviewsDir } from "../extensions/lib/reviews.ts";
import guard from "../extensions/guard.ts";
import init from "../extensions/init.ts";
import models from "../extensions/models.ts";
import verify from "../extensions/verify.ts";
import { verifyState } from "../extensions/lib/verify-state.ts";
import { writeWatchRecord } from "../extensions/lib/pr-watch.ts";

/** Temp folders this file makes, removed when its tests end. */
const made: string[] = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}


// Isolate git from the machine's own config (the guard's git calls inherit this process's environment).
process.env.HOME = mkdtempSync(join(tmpdir(), "home-"));
process.env.XDG_CONFIG_HOME = join(process.env.HOME, ".config");
process.env.GIT_CONFIG_NOSYSTEM = "1";

type Handler = (event: any, ctx: any) => unknown;

// The guard's session record lives in the environment and on globalThis: each test starts without one.
beforeEach(() => {
	delete process.env.ENG_KIT_GUARD_BASELINE;
	verifyState.guardBaseline = undefined;
	verifyState.unverified = false;
});

function fakePi(execCodes: Record<string, number> = {}, onExec: (command: string) => void = () => {}) {
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ message: any; options: any }> = [];
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const execs: string[] = [];
	const modelCalls: string[] = [];
	const pi = {
		async setModel(model: any) {
			modelCalls.push(`model:${model.provider}/${model.id}`);
			return true;
		},
		setThinkingLevel(level: string) {
			modelCalls.push(`thinking:${level}`);
		},
		on(event: string, handler: Handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		sendMessage(message: any, options?: any) {
			sent.push({ message, options });
		},
		sendUserMessage(content: any, options?: any) {
			sent.push({ message: { user: content }, options });
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		async exec(_shell: string, args: string[]) {
			const command = args[args.length - 1]!;
			execs.push(command);
			onExec(command);
			const code = execCodes[command] ?? 0;
			return { stdout: code === 0 ? "ok" : `boom in ${command}`, stderr: "", code, killed: false };
		},
	};
	const emit = async (event: string, payload: any, ctx: any) => {
		let result: unknown;
		for (const h of handlers.get(event) ?? []) result = (await h({ type: event, ...payload }, ctx)) ?? result;
		return result as any;
	};
	return { pi: pi as any, handlers, sent, tools, commands, execs, modelCalls, emit };
}

function ctx(cwd: string, opts: { hasUI?: boolean; confirm?: boolean; trusted?: boolean } = {}) {
	const notes: string[] = [];
	const asked: string[] = [];
	return {
		cwd,
		hasUI: opts.hasUI ?? true,
		isProjectTrusted: () => opts.trusted ?? true,
		notes,
		asked,
		ui: {
			confirm: async (title: string, message: string) => (asked.push(`${title} ${message}`), opts.confirm ?? false),
			notify: (m: string) => notes.push(m),
			setStatus: () => {},
			setWorkingMessage: () => {},
		},
	};
}

function project(files: Record<string, string>) {
	const dir = temp("kit-");
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(resolve(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	return dir;
}

// ---------- package manifest ----------

test("package.json is a pi package exposing skills, prompts and all extensions", () => {
	const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"));
	assert.ok(pkg.keywords.includes("pi-package"));
	assert.deepEqual(pkg.pi.skills, ["./skills"]);
	assert.deepEqual(pkg.pi.prompts, ["./prompts/*.md"]);
	assert.deepEqual(pkg.pi.extensions, [
		"./extensions/bootstrap.ts",
		"./extensions/guard.ts",
		"./extensions/verify.ts",
		"./extensions/models.ts",
		"./extensions/init.ts",
		"./extensions/pr-watch.ts",
	]);
	for (const dep of Object.keys(pkg.dependencies ?? {})) assert.ok(!dep.startsWith("@earendil-works/"), `${dep} must be a peer dependency`);
});

// ---------- bootstrap ----------

test("bootstrap injects using-skills into every request as one user message after compaction summaries", async () => {
	const { pi, emit, handlers } = fakePi();
	bootstrap(pi);
	assert.deepEqual([...handlers.keys()], ["context"], "stateless: no lifecycle flags to get out of sync");

	const summary = { role: "compactionSummary", summary: "earlier" };
	const user = { role: "user", content: "hi", timestamp: 1 };
	const result = await emit("context", { messages: [summary, user] }, {});
	assert.equal(result.messages.length, 3);
	assert.equal(result.messages[0], summary);
	assert.equal(result.messages[1].role, "user");
	const text = result.messages[1].content[0].text as string;
	assert.ok(text.includes(BOOTSTRAP_MARKER));
	assert.ok(text.includes("## The rule"), "skill body is inlined");
	assert.ok(!text.includes("description:"), "frontmatter is stripped");

	assert.equal(await emit("context", { messages: result.messages }, {}), undefined, "no duplicate while marker present");
	// context edits are not persisted, so a later agent run (next prompt, follow-up) must get it again
	const later = await emit("context", { messages: [user, { role: "assistant", content: "ok" }, user] }, {});
	assert.equal(later.messages.length, 4);
	assert.ok(later.messages[0].content[0].text.includes(BOOTSTRAP_MARKER));
});

// ---------- guard ----------

test("guard blocks, confirms and allows tool calls", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const dir = project({});

	const blocked = await emit("tool_call", { toolName: "bash", input: { command: "git push --force" } }, ctx(dir));
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /force-with-lease/);

	assert.equal(await emit("tool_call", { toolName: "bash", input: { command: "npm test" } }, ctx(dir)), undefined);
	assert.equal((await emit("tool_call", { toolName: "read", input: { path: ".env" } }, ctx(dir))).block, true);

	const push = { toolName: "bash", input: { command: "git push origin feature" } };
	assert.equal(await emit("tool_call", push, ctx(dir, { confirm: true })), undefined, "confirmed by human");
	assert.equal((await emit("tool_call", push, ctx(dir, { confirm: false }))).block, true, "declined by human");
	assert.match((await emit("tool_call", push, ctx(dir, { hasUI: false }))).reason, /unavailable/, "no UI means block");
});

test("guard: in a workspace, a write of a repository's CI pipeline asks", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	const c = ctx(dir, { confirm: false });
	const write = await emit("tool_call", { toolName: "write", input: { path: "a/.github/workflows/ci.yml" } }, c);
	assert.equal(write?.block, true, "the write is asked about");
	assert.match(write.reason, /CI\/release pipeline/);
	assert.equal(c.asked.length, 1, "asked, then declined");
});

test("guard: in a workspace, a repository's restrictions always apply and its loosening only in a trusted project", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "a", ".pi"), { recursive: true });
	writeFileSync(join(dir, "a", ".pi", "guard.json"), JSON.stringify({ allow: ["npm run deploy"], block: ["make release"] }));
	const deploy = { toolName: "bash", input: { command: "cd a && npm run deploy" } };
	assert.equal(await emit("tool_call", deploy, ctx(dir, { trusted: true })), undefined);
	assert.equal((await emit("tool_call", deploy, ctx(dir, { trusted: false, confirm: false }))).block, true);
	const release = await emit("tool_call", { toolName: "bash", input: { command: "cd a && make release" } }, ctx(dir, { trusted: false }));
	assert.equal(release.block, true);
	assert.match(release.reason, /make release/);
});

test("guard: in a workspace, a repository's guard config is asked about in every form, also before git init", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "a", ".pi"), { recursive: true });
	for (const command of ["cd a/.pi && echo '{}' > guard.json", "echo '{}' > a/.pi/./guard.json"]) {
		const c = ctx(dir, { confirm: false });
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command } }, c))?.block, true, command);
		assert.equal(c.asked.length, 1, command);
	}
	const c = ctx(dir, { confirm: false });
	assert.equal((await emit("tool_call", { toolName: "write", input: { path: "x/.pi/guard.json" } }, c))?.block, true, "x has no .git yet");
	assert.equal(c.asked.length, 1);
});

test("guard: in a workspace, a PowerShell landing can't be placed and is blocked", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir, git } = workspaceProject();
	git("a", "switch", "-qc", "feat/x");
	mkdirSync(join(dir, "a", "docs", "tasks"), { recursive: true });
	writeFileSync(join(dir, "a", "docs", "tasks", "t.md"), "# T\n");
	git("a", "add", "-A");
	git("a", "commit", "-qm", "task");
	const pr = await emit("tool_call", { toolName: "powershell", input: { command: "Set-Location a; gh pr create" } }, ctx(dir));
	assert.equal(pr?.block, true);
	assert.match(pr.reason, /can't tell which repository/);
});

test("guard: in a workspace, a repository cloned after the session started pushes only with a question", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	await emit("session_start", { reason: "startup" }, ctx(dir));
	const remote = temp("kit-remote-");
	spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
	const c = join(dir, "c");
	const run = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: c });
	mkdirSync(c);
	run("init", "-q", "-b", "main");
	run("commit", "-q", "--allow-empty", "-m", "init");
	run("remote", "add", "origin", remote);
	run("push", "-q", "origin", "main");
	run("switch", "-qc", "feat/x");
	const asked = ctx(dir, { confirm: false });
	assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "git -C c push" } }, asked))?.block, true);
	assert.match(asked.asked[0] ?? "", /pushes to a remote/);
});

test("guard: in a workspace, an untrusted project ignores a repository's reviewGate and workDocs", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir, git } = workspaceProject();
	git("a", "switch", "-qc", "feat/x");
	mkdirSync(join(dir, "a", "docs", "tasks"), { recursive: true });
	writeFileSync(join(dir, "a", "docs", "tasks", "t.md"), "# T\n");
	git("a", "add", "-A");
	git("a", "commit", "-qm", "task");
	mkdirSync(join(dir, "a", ".pi"));
	writeFileSync(join(dir, "a", ".pi", "guard.json"), JSON.stringify({ reviewGate: false, workDocs: [] }));
	const pr = { toolName: "bash", input: { command: "cd a && gh pr create --fill" } };
	const untrusted = await emit("tool_call", pr, ctx(dir, { trusted: false }));
	assert.equal(untrusted?.block, true);
	assert.match(untrusted.reason, /Task files would reach/);
	assert.equal(await emit("tool_call", pr, ctx(dir, { trusted: true })), undefined, "trusted: a's task-file rule is off and its gate waived");
});

test("guard: in a workspace, a repository's broken config and its rules name that config", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "a", ".pi"), { recursive: true });
	writeFileSync(join(dir, "a", ".pi", "guard.json"), JSON.stringify({ block: ["make release", "(unclosed"] }));
	const c = ctx(dir);
	const blocked = await emit("tool_call", { toolName: "bash", input: { command: "echo $(cd b) && make release" } }, c);
	assert.match(blocked.reason, /make release\/ in a\/\.pi\/guard\.json/);
	assert.ok(c.notes.some((n) => /invalid regex ignored in a\/\.pi\/guard\.json/.test(n)), JSON.stringify(c.notes));
	mkdirSync(join(dir, "b", ".pi"));
	writeFileSync(join(dir, "b", ".pi", "guard.json"), "{");
	const broken = ctx(dir);
	await emit("tool_call", { toolName: "bash", input: { command: "ls" } }, broken);
	assert.ok(broken.notes.some((n) => /b[\\/]\.pi[\\/]guard\.json/.test(n)), JSON.stringify(broken.notes));
});

/** A repository `c` cloned into `dir` with a work branch `feat/x` that has a remote: pushing it is an own-branch push. */
function cloneLater(dir: string, name = "c") {
	const remote = temp("kit-remote-");
	spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
	const c = join(dir, name);
	const run = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: c });
	mkdirSync(c);
	run("init", "-q", "-b", "main");
	run("commit", "-q", "--allow-empty", "-m", "init");
	run("remote", "add", "origin", remote);
	run("push", "-q", "origin", "main");
	run("switch", "-qc", "feat/x");
}

test("guard: without a session_start, the baseline is the folder at the first check", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	assert.equal(await emit("tool_call", { toolName: "bash", input: { command: "ls" } }, ctx(dir)), undefined);
	cloneLater(dir);
	assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "git -C c push" } }, ctx(dir, { confirm: false })))?.block, true);
});

/** A pi write of `file` under `dir`, refused at its question: what the guard asked, if anything. */
async function writeAsks(emit: ReturnType<typeof fakePi>["emit"], dir: string, cwd: string, file: string): Promise<string | undefined> {
	const c = ctx(cwd, { confirm: false });
	await emit("tool_call", { toolName: "write", input: { path: join(dir, file), content: "x" } }, c);
	return c.asked[0];
}

test("guard: the hooks folder a repository configures asks, as the session read it at its start", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const dir = project({});
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "core.hooksPath", "tools/hooks"], { cwd: dir });
	await emit("session_start", { reason: "startup" }, ctx(dir));
	assert.match((await writeAsks(emit, dir, dir, "tools/hooks/pre-commit")) ?? "", /git hook/);
	execFileSync("git", ["config", "core.hooksPath", "other"], { cwd: dir });
	assert.equal(await writeAsks(emit, dir, dir, "other/pre-commit"), undefined, "read once, at the start");
});

test("guard: a child keeps its parent's hooks folders; an older parent's record without them keeps its trust, and the child reads the parent folder's hooks itself", async () => {
	const saved = process.env.ENG_KIT_GUARD_BASELINE;
	delete process.env.ENG_KIT_GUARD_BASELINE;
	try {
		const dir = project({});
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "core.hooksPath", "tools/hooks"], { cwd: dir });
		const parent = fakePi();
		guard(parent.pi);
		await parent.emit("session_start", { reason: "startup" }, ctx(dir));
		execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dir });
		const child = fakePi();
		guard(child.pi);
		await child.emit("session_start", { reason: "startup" }, ctx(dir));
		assert.match((await writeAsks(child.emit, dir, dir, "tools/hooks/pre-commit")) ?? "", /git hook/, "the parent's record");

		// An older parent's record (no hooks): the child keeps it, its trust included, and reads the parent folder's hooks itself.
		const old = project({ ".pi/guard.json": JSON.stringify({ allow: ["^npm publish"] }) });
		execFileSync("git", ["init", "-q"], { cwd: old });
		execFileSync("git", ["config", "core.hooksPath", "tools/hooks"], { cwd: old });
		process.env.ENG_KIT_GUARD_BASELINE = JSON.stringify({ cwd: old, trusted: false, baseline: {} });
		const older = fakePi();
		guard(older.pi);
		await older.emit("session_start", { reason: "startup" }, ctx(old));
		const publish = ctx(old, { confirm: false });
		await older.emit("tool_call", { toolName: "bash", input: { command: "npm publish" } }, publish);
		assert.match(publish.asked[0] ?? "", /publishes a release/, "the parent's distrust is kept: the allow rule doesn't loosen");
		assert.match((await writeAsks(older.emit, old, old, "tools/hooks/pre-commit")) ?? "", /git hook/, "the parent folder's hooks, read by the child");
	} finally {
		if (saved === undefined) delete process.env.ENG_KIT_GUARD_BASELINE;
		else process.env.ENG_KIT_GUARD_BASELINE = saved;
	}
});

test("guard: in a workspace, each repository's own hooks folder asks under it", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir, git } = workspaceProject({});
	git("a", "config", "core.hooksPath", "h");
	await emit("session_start", { reason: "startup" }, ctx(dir));
	assert.match((await writeAsks(emit, dir, dir, "a/h/pre-commit")) ?? "", /git hook/);
	assert.equal(await writeAsks(emit, dir, dir, "b/h/pre-commit"), undefined);
});

test("guard: a child pi process in the same folder takes its parent's baseline", async () => {
	const { dir } = workspaceProject();
	const saved = process.env.ENG_KIT_GUARD_BASELINE;
	delete process.env.ENG_KIT_GUARD_BASELINE;
	try {
		const parent = fakePi();
		guard(parent.pi);
		await parent.emit("session_start", { reason: "startup" }, ctx(dir));
		cloneLater(dir);
		const child = fakePi();
		guard(child.pi);
		await child.emit("session_start", { reason: "startup" }, ctx(dir));
		assert.equal((await child.emit("tool_call", { toolName: "bash", input: { command: "git -C c push" } }, ctx(dir, { confirm: false })))?.block, true);
	} finally {
		if (saved === undefined) delete process.env.ENG_KIT_GUARD_BASELINE;
		else process.env.ENG_KIT_GUARD_BASELINE = saved;
	}
});

test("guard: in a workspace, the review gate holds a PowerShell landing even with task files off", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject({ ...COMMANDS, ".pi/guard.json": JSON.stringify({ workDocs: [] }) });
	const pr = await emit("tool_call", { toolName: "powershell", input: { command: "Set-Location a; gh pr create --fill" } }, ctx(dir, { confirm: false }));
	assert.equal(pr?.block, true);
	assert.match(pr.reason, /can't tell which checkout/);
});

test("guard: in a workspace, the review gate holds a PR named by GH_REPO even with task files off", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject({ ...COMMANDS, ".pi/guard.json": JSON.stringify({ workDocs: [] }) });
	const pr = await emit("tool_call", { toolName: "bash", input: { command: "GH_REPO=org/a gh pr create -H feat/x --fill" } }, ctx(dir, { confirm: false }));
	assert.equal(pr?.block, true);
	assert.match(pr.reason, /can't tell which repository/);
});

test("guard: a child pi process started in a repository cloned into the workspace pushes only with a question", async () => {
	const { dir } = workspaceProject();
	const saved = process.env.ENG_KIT_GUARD_BASELINE;
	delete process.env.ENG_KIT_GUARD_BASELINE;
	try {
		const parent = fakePi();
		guard(parent.pi);
		await parent.emit("session_start", { reason: "startup" }, ctx(dir));
		cloneLater(dir);
		const child = fakePi();
		guard(child.pi);
		const c = join(dir, "c");
		await child.emit("session_start", { reason: "startup" }, ctx(c));
		assert.equal((await child.emit("tool_call", { toolName: "bash", input: { command: "git push" } }, ctx(c, { confirm: false })))?.block, true);
		assert.match(String(process.env.ENG_KIT_GUARD_BASELINE), new RegExp(JSON.stringify(dir).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the child keeps the parent's record");
	} finally {
		if (saved === undefined) delete process.env.ENG_KIT_GUARD_BASELINE;
		else process.env.ENG_KIT_GUARD_BASELINE = saved;
	}
});

/** A parent pi session in `parent`, and a child pi process (a subagent) in `child`, sharing the environment record. */
async function parentAndChild(parent: string, child: string, between: () => void = () => {}, trust: { parent?: boolean; child?: boolean } = {}) {
	const saved = process.env.ENG_KIT_GUARD_BASELINE;
	delete process.env.ENG_KIT_GUARD_BASELINE;
	const p = fakePi();
	guard(p.pi);
	await p.emit("session_start", { reason: "startup" }, ctx(parent, { trusted: trust.parent ?? true }));
	between();
	const c = fakePi();
	guard(c.pi);
	await c.emit("session_start", { reason: "startup" }, ctx(child, { trusted: trust.child ?? true }));
	return { emit: c.emit, restore: () => (saved === undefined ? delete process.env.ENG_KIT_GUARD_BASELINE : (process.env.ENG_KIT_GUARD_BASELINE = saved)) };
}

test("guard: a child below a workspace folder that isn't a repository doesn't push a later clone silently", async () => {
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "tmp"));
	const { emit, restore } = await parentAndChild(dir, join(dir, "tmp"), () => cloneLater(join(dir, "tmp")));
	try {
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "git -C c push" } }, ctx(join(dir, "tmp"), { confirm: false })))?.block, true);
	} finally {
		restore();
	}
});

test("guard: a child in a workspace repository keeps what that repository restricted at the start", async () => {
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "a", ".pi"));
	writeFileSync(join(dir, "a", ".pi", "guard.json"), JSON.stringify({ block: ["make release"] }));
	const { emit, restore } = await parentAndChild(dir, join(dir, "a"), () => rmSync(join(dir, "a", ".pi"), { recursive: true }));
	try {
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "make release" } }, ctx(join(dir, "a"))))?.block, true);
	} finally {
		restore();
	}
});

test("guard: in one repository, a child in a subfolder pushes its own work branch without a question", async () => {
	const dir = temp("kit-");
	cloneLater(dir, "r");
	const r = join(dir, "r");
	mkdirSync(join(r, "packages", "x"), { recursive: true });
	const { emit, restore } = await parentAndChild(r, join(r, "packages", "x"));
	try {
		assert.equal(await emit("tool_call", { toolName: "bash", input: { command: "git push" } }, ctx(join(r, "packages", "x"), { confirm: false })), undefined);
	} finally {
		restore();
	}
});

/** A repository `r` in a temp folder with a remote, a committed `.pi/guard.json` and the work branch `feat/x`. */
function repoWithGuard(guardJson: object, dir = temp("kit-")) {
	cloneLater(dir, "r");
	const r = join(dir, "r");
	const run = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: r, encoding: "utf8" });
	mkdirSync(join(r, ".pi"));
	writeFileSync(join(r, ".pi", "guard.json"), JSON.stringify(guardJson));
	run("add", "-A");
	run("commit", "-q", "-m", "guard");
	return { dir, r, run };
}

test("guard: a child in a worktree below the session keeps its own checkout's CI, protected paths and push", async () => {
	const { r, run } = repoWithGuard({ protectedPaths: ["db/"] });
	assert.equal(run("worktree", "add", "-q", join(r, ".worktrees", "x"), "-b", "feat/w").status, 0);
	const wt = join(r, ".worktrees", "x");
	const { emit, restore } = await parentAndChild(r, wt);
	try {
		assert.match((await emit("tool_call", { toolName: "write", input: { path: "db/m.sql" } }, ctx(wt)))?.reason ?? "", /protected by/, "the worktree's protected path");
		const asked = ctx(wt, { confirm: false });
		assert.equal((await emit("tool_call", { toolName: "write", input: { path: ".github/workflows/ci.yml" } }, asked))?.block, true);
		assert.match(asked.asked[0] ?? "", /CI\/release pipeline/);
		assert.equal(await emit("tool_call", { toolName: "bash", input: { command: "git push" } }, ctx(wt, { confirm: false })), undefined, "its own branch");
	} finally {
		restore();
	}
});

test("guard: a child in a repository below the folder pi started in is judged by that repository's own config", async () => {
	// pi started two levels above the repository, so the record's folder holds it without being a workspace of it.
	const above = temp("kit-");
	mkdirSync(join(above, "code"));
	const { r } = repoWithGuard({ block: ["make release"] }, join(above, "code"));
	const { emit, restore } = await parentAndChild(above, r);
	try {
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "make release" } }, ctx(r)))?.block, true);
	} finally {
		restore();
	}
});

test("guard: a trusted child of an untrusted session gets no loosening from the session's config", async () => {
	const { r } = repoWithGuard({ allow: ["npm run deploy"], reviewGate: false });
	mkdirSync(join(r, "packages", "x"), { recursive: true });
	const child = join(r, "packages", "x");
	const { emit, restore } = await parentAndChild(r, child, () => {}, { parent: false, child: true });
	try {
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "npm run deploy" } }, ctx(child, { trusted: true, hasUI: false })))?.block, true);
	} finally {
		restore();
	}
});

test("guard: a trusted child in its untrusted parent's own folder gets no loosening from that folder's config", async () => {
	const { r } = repoWithGuard({ allow: ["npm run deploy"], reviewGate: false });
	const { emit, restore } = await parentAndChild(r, r, () => {}, { parent: false, child: true });
	try {
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "npm run deploy" } }, ctx(r, { trusted: true, hasUI: false })))?.block, true);
	} finally {
		restore();
	}
});

test("guard: a trusted child outside its untrusted parent's folder gets no loosening from its own checkout's config", async () => {
	const { dir, r, run } = repoWithGuard({ allow: ["npm run deploy"], reviewGate: false });
	const sibling = join(dir, "r-feat");
	assert.equal(run("worktree", "add", "-q", sibling, "-b", "feat/s").status, 0);
	const { emit, restore } = await parentAndChild(r, sibling, () => {}, { parent: false, child: true });
	try {
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "npm run deploy" } }, ctx(sibling, { trusted: true, hasUI: false })))?.block, true);
	} finally {
		restore();
	}
});

test("guard: a read through a symlink to a secret file is blocked", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const { dir } = workspaceProject();
	writeFileSync(join(dir, "a", ".env"), "TOKEN=x\n");
	symlinkSync(join(dir, "a", ".env"), join(dir, "a", "dev.cfg"));
	assert.equal((await emit("tool_call", { toolName: "read", input: { path: "a/dev.cfg" } }, ctx(dir)))?.block, true);
});

test("guard honours .pi/guard.json, but only trusted projects may relax confirmation", async () => {
	const { pi, emit } = fakePi();
	guard(pi);
	const dir = project({ ".pi/guard.json": JSON.stringify({ allow: ["^git push origin feature"], protectedPaths: ["db/migrations/"], block: ["(unclosed"] }) });
	const push = { toolName: "bash", input: { command: "git push origin feature" } };

	assert.equal(await emit("tool_call", push, ctx(dir, { trusted: true })), undefined);
	assert.equal((await emit("tool_call", push, ctx(dir, { trusted: false, confirm: false }))).block, true);
	const c = ctx(dir);
	assert.equal((await emit("tool_call", { toolName: "write", input: { path: "db/migrations/1.sql" } }, c)).block, true);
	assert.ok(c.notes.some((n) => n.includes("invalid regex")), "bad regex is reported, not thrown");
});

// ---------- verify ----------

test("verify reminds once after unverified edits and clears after a green run", async () => {
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n- `npm run typecheck`\n" });
	const { pi, emit, sent, tools } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);

	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "no edits, no reminder");

	await emit("tool_result", { toolName: "edit", input: { path: "a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.equal(sent[0]!.options.triggerTurn, true);
	assert.match(sent[0]!.message.content, /run_verification/);

	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "at most one reminder per user prompt");

	await emit("input", { text: "go on", source: "interactive" }, c);
	// An edit in this prompt: only edits no earlier agent_end judged get a follow-up.
	await emit("tool_result", { toolName: "edit", input: { path: "a.ts" }, isError: false }, c);
	await emit("tool_result", { toolName: "bash", input: { command: "npm test" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "one of two checks is not proof");

	await emit("input", { text: "again", source: "interactive" }, c);
	const result = await tools.get("run_verification").execute("id", {}, undefined, undefined, c);
	assert.equal(result.details.ok, true);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "green run clears the gate");
});

test("verify sends a follow-up once per set of edits; later prompts without edits only tell the user once", async () => {
	// Claude Code transcripts (2026-10..11): 40% of verify-gate firings repeated the previous one's file list.
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "the edits get one follow-up");
	// The agent answers the follow-up, edits again, and stops: the answer's edits are judged too.
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);

	await emit("input", { text: "a question", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "a prompt without edits gets no follow-up");
	assert.equal(c.notes.filter((n) => /earlier edits are still unverified.*src\/a\.ts/.test(n)).length, 1, "the user is told");
	await emit("input", { text: "another", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(c.notes.filter((n) => /earlier edits are still unverified/.test(n)).length, 1, "once per set of edits");

	await emit("input", { text: "fix it", source: "interactive" }, c);
	await emit("tool_result", { toolName: "write", input: { path: "src/b.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "a new edit gets a follow-up again");
	await emit("input", { text: "thanks", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "the agent_end that followed up judged the edits");
});

test("verify: only the turn the verify follow-up started judges its answer's edits", async () => {
	// Review of pi 0.38.3: a later run in the same user message (another gate's follow-up, an extension's message) kept
	// remindedThisPrompt set, so its edits were judged without ever getting a verify follow-up.
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "the follow-up's turn ends");
	await emit("input", { text: "/onboard", source: "extension" }, c);
	await emit("tool_result", { toolName: "write", input: { path: "src/b.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "still one verify follow-up per user message");
	await emit("input", { text: "next", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "the extension run's edits were never followed up: they are now");
});

test("verify: without a UI the follow-up still comes once per user message", async () => {
	// A notice reaches no one there, so the 0.38.2 behavior stays.
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	await emit("input", { text: "next", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2);
});

test("verify: a run the PR watcher's event starts counts as a new prompt (R9)", async () => {
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	await emit("before_agent_start", { messageType: "custom", message: { customType: "pr-watch", content: "PR watcher event" } }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/b.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "the woken run's edits get their own follow-up");
	// Other runs keep the prompt's state: the gate's own follow-up run and an extension's user message.
	await emit("before_agent_start", { messageType: "custom", message: { customType: "verify-gate", content: "follow-up" } }, c);
	await emit("before_agent_start", { messageType: "user", prompt: "x" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/c.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "no follow-up after a follow-up in the same prompt");
});

test("verify: a watcher message queued into a running run counts as a new prompt", async () => {
	// A watcher event that arrives while a run is going is delivered into it (a queued follow-up), with no new run.
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	await emit("before_agent_start", { messageType: "custom", message: { customType: "verify-gate", content: "follow-up" } }, c);
	await emit("message_start", { message: { role: "custom", customType: "pr-watch", content: "PR watcher event" } }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/b.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "edits after the wake get their own follow-up");
	// Other messages keep the prompt's state: the gate's own follow-up and a user message delivered the same way.
	await emit("message_start", { message: { role: "custom", customType: "verify-gate", content: "follow-up" } }, c);
	await emit("message_start", { message: { role: "user", content: "x" } }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/c.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "no follow-up after a follow-up in the same prompt");
});

test("verify: a run the watcher's event starts resets once per wake, though pi resets it twice", async () => {
	// pi emits before_agent_start and then the event's own message_start for such a run (pi-agent-core agent-loop).
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	const wake = { role: "custom", customType: "pr-watch", content: "PR watcher event" };
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	await emit("before_agent_start", { messageType: "custom", message: wake }, c);
	await emit("message_start", { message: wake }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/b.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "the woken run's edits get one follow-up");
	await emit("before_agent_start", { messageType: "custom", message: { customType: "verify-gate", content: "follow-up" } }, c);
	await emit("message_start", { message: { role: "custom", customType: "verify-gate", content: "follow-up" } }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/c.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 2, "and no more in the same prompt");
});

test("verify ignores edits outside the project and doc edits by default", async () => {
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	for (const path of ["README.md", "docs/tasks/x.md", "/tmp/elsewhere/a.ts", "../sibling/b.ts"]) {
		await emit("tool_result", { toolName: "write", input: { path }, isError: false }, c);
	}
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "nothing the checks verify changed");
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
});

/** A git repository with `src/a.ts` committed and the given files, so shell changes are found from the working tree. */
function gitProject(files: Record<string, string>) {
	const dir = project({ ...files, "src/a.ts": "export const a = 1;\n" });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-q", "-m", "initial");
	return { dir, edit: (content: string) => writeFileSync(join(dir, "src/a.ts"), content) };
}

const COMMANDS = { "AGENTS.md": "## Commands\n- `npm test`\n- `npm run typecheck`\n" };

test("verify: a file changed from the shell marks the workspace, also when the command fails", async () => {
	for (const isError of [false, true]) {
		const { dir, edit } = gitProject(COMMANDS);
		const { pi, emit, sent } = fakePi();
		verify(pi);
		const c = ctx(dir);
		await emit("session_start", { reason: "startup" }, c);
		edit("export const a = 2;\n");
		await emit("tool_result", { toolName: "bash", input: { command: "cat > src/a.ts <<'EOF'\nexport const a = 2;\nEOF" }, isError }, c);
		await emit("agent_end", { messages: [] }, c);
		assert.equal(sent.length, 1, `isError: ${isError}`);
		assert.match(sent[0]!.message.content, /src\/a\.ts/);
	}
});

test("verify: a verification run's own changes owe the checks that didn't run in it, not itself", async () => {
	// User ruling 2026-11-14 (0.39.0 review round 1, R11 «Везде»): npm test passed before the typecheck run changed the code.
	const { dir, edit } = gitProject(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "sed -i '' 's/1/2/' src/a.ts", false, () => edit("export const a = 2;\n"));
	await bashCall(emit, c, "npm test");
	await bashCall(emit, c, "npm run typecheck", false, () => edit("export const a = 3;\n"));
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /`npm test`/);
	assert.doesNotMatch(sent[0]!.message.content, /`npm run typecheck`/, "the typecheck run's own change doesn't owe it again");
});

test("verify: outside git the command's text decides", async () => {
	const dir = project(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "bash", input: { command: "echo x > /tmp/y" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "a write outside the project");
	await emit("tool_result", { toolName: "bash", input: { command: "echo x > src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
});

test("verify: outside git, $HOME is the shell's in bash and PowerShell's own variable in powershell", async () => {
	const dir = project(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "bash", input: { command: "echo x > $HOME/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "a write into the home folder");
	await emit("tool_result", { toolName: "powershell", input: { command: "echo x > $HOME/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "a write the hook can't place");
});

test("verify: without commands the user gets one notice and the agent no follow-up", async () => {
	const dir = project({});
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "nothing to run, so no follow-up");
	assert.equal(c.notes.length, 1);
	assert.match(c.notes[0]!, /no verification commands/i);
	assert.match(c.notes[0]!, /\.pi\/verify\.json/);
	assert.match(c.notes[0]!, /kit-init/);
	await emit("input", { text: "more", source: "interactive" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/b.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(c.notes.length, 1, "once per session");
});

test("verify: the follow-up asks for the complete final report", async () => {
	const dir = project(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	const text = sent[0]!.message.content;
	assert.match(text, /complete final report/);
	assert.match(text, /what changed/);
	assert.match(text, /what the user must do next/);
	assert.match(text, /the checks you ran and their results/);
});

/** One bash call as pi reports it: `tool_call` before it runs, `tool_result` after, with the same id. */
async function bashCall(emit: (event: string, payload: any, ctx: any) => Promise<unknown>, c: any, command: string, isError = false, during = () => {}) {
	const toolCallId = `call-${Math.random()}`;
	await emit("tool_call", { toolName: "bash", toolCallId, input: { command } }, c);
	during();
	await emit("tool_result", { toolName: "bash", toolCallId, input: { command }, isError }, c);
}

test("verify: committing after a green run is not an edit", async () => {
	const { dir, edit } = gitProject(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "sed -i '' 's/1/2/' src/a.ts", false, () => edit("export const a = 2;\n"));
	await bashCall(emit, c, "npm test");
	await bashCall(emit, c, "npm run typecheck");
	await bashCall(emit, c, "git commit -qam 'a = 2'", false, () => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "a = 2"], { cwd: dir }));
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0);
	assert.equal(verifyState.unverified, false);
});

test("verify: a write chained with a check, or made by a failed check, is not exempt", async () => {
	const cases: Array<[string, boolean]> = [
		["npm test && sed -i '' 's/1/2/' src/a.ts", false],
		["npm test; cat > src/a.ts <<'EOF'\nexport const a = 2;\nEOF", false],
		["npm test", true],
	];
	for (const [command, isError] of cases) {
		const { dir, edit } = gitProject(COMMANDS);
		const { pi, emit, sent } = fakePi();
		verify(pi);
		const c = ctx(dir);
		await emit("session_start", { reason: "startup" }, c);
		await bashCall(emit, c, command, isError, () => edit("export const a = 2;\n"));
		await emit("agent_end", { messages: [] }, c);
		assert.equal(sent.length, 1, command);
		assert.match(sent[0]!.message.content, /src\/a\.ts/, command);
	}
});

test("verify: run_verification reports output over pi's limit as an output-limit failure, not a timeout", async () => {
	const { dir } = gitProject(COMMANDS);
	const f = fakePi();
	// pi 1.5 stops a check whose output passes its cap: killed, truncated and a nonzero code.
	f.pi.exec = async () => ({ stdout: "x".repeat(100), stderr: "", code: 1, killed: true, truncated: true });
	verify(f.pi);
	const c = ctx(dir);
	await f.emit("session_start", { reason: "startup" }, c);
	const result = await f.tools.get("run_verification").execute("id", {}, undefined, undefined, c);
	const text = result.content.map((p: { text: string }) => p.text).join("\n");
	assert.equal(result.details.ok, false);
	assert.match(text, /OUTPUT LIMIT/);
	assert.doesNotMatch(text, /TIMEOUT/);
});

test("verify: run_verification counts earlier changes, but not its own", async () => {
	const failing = gitProject(COMMANDS);
	const f = fakePi({ "npm test": 1 });
	verify(f.pi);
	const fc = ctx(failing.dir);
	await f.emit("session_start", { reason: "startup" }, fc);
	failing.edit("export const a = 2;\n");
	await f.tools.get("run_verification").execute("id", {}, undefined, undefined, fc);
	await f.emit("agent_end", { messages: [] }, fc);
	assert.equal(f.sent.length, 1, "the change before a failed run is marked");
	assert.match(f.sent[0]!.message.content, /src\/a\.ts/);

	const own = gitProject(COMMANDS);
	const o = fakePi({}, (command) => command === "npm run typecheck" && own.edit("export const a = 3;\n"));
	verify(o.pi);
	const oc = ctx(own.dir);
	await o.emit("session_start", { reason: "startup" }, oc);
	await o.tools.get("run_verification").execute("id", {}, undefined, undefined, oc);
	await o.emit("agent_end", { messages: [] }, oc);
	assert.equal(o.sent.length, 0, "a formatter run by the checks is theirs");
});

test("verify: a broken .pi/verify.json still gets a follow-up naming the error", async () => {
	const dir = project({ ".pi/verify.json": '{"commands": ["npm test"],}', "package.json": '{"scripts":{"test":"node --test"}}' });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "src/a.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /verify\.json/);
	assert.match(sent[0]!.message.content, /JSON|parse|Unexpected|Expected/i);
	await emit("input", { text: "next", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "judged edits get no second follow-up");
	assert.equal(c.notes.filter((n) => /can't be read/.test(n)).length, 1, "the user is told the commands can't be read");
});

test("verify: without a UI, changes between tool calls aren't this process's", async () => {
	const { dir, edit } = gitProject(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	edit("export const a = 2;\n");
	await bashCall(emit, c, "ls");
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "a sibling's write");
	await bashCall(emit, c, "node gen.js", false, () => edit("export const a = 3;\n"));
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "its own command's write");
});

test("verify: in a project with one command, a write chained after it still gets a follow-up", async () => {
	for (const command of ["npm test && sed -i '' 's/1/2/' src/a.ts", "npm test && grep -v x src/a.ts > src/b.ts", "npm test | tail -5"]) {
		const { dir, edit } = gitProject({ "package.json": '{"scripts":{"test":"node --test"}}', "package-lock.json": "{}" });
		const { pi, emit, sent } = fakePi();
		verify(pi);
		const c = ctx(dir);
		await emit("session_start", { reason: "startup" }, c);
		await bashCall(emit, c, command, false, () => edit("export const a = 2;\n"));
		await emit("agent_end", { messages: [] }, c);
		assert.equal(sent.length, 1, command);
	}
});

test("verify: a check reported without its tool_call can't claim earlier changes", async () => {
	const { dir, edit } = gitProject(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	edit("export const a = 2;\n");
	await emit("tool_result", { toolName: "bash", toolCallId: "no-call", input: { command: "npm test" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
});

test("verify: a worker subagent's changes are counted as its call's, with or without a UI", async () => {
	const { dir, edit } = gitProject(COMMANDS);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	writeFileSync(join(dir, "src/sibling.ts"), "a sibling's write before the call\n");
	await emit("tool_call", { toolName: "subagent", toolCallId: "w0", input: {} }, c);
	await emit("tool_result", { toolName: "subagent", toolCallId: "w0", input: {}, content: [], isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "a change before the call isn't the worker's");
	await emit("input", { text: "next", source: "interactive" }, c);
	await emit("tool_call", { toolName: "subagent", toolCallId: "w1", input: {} }, c);
	edit("export const a = 2;\n");
	await emit("tool_result", { toolName: "subagent", toolCallId: "w1", input: {}, content: [], isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /src\/a\.ts/);
});

/** A folder outside git holding repositories `a` (committed `f.ts`) and `b` (committed `m.ts`), with verification commands. */
function workspaceProject(files: Record<string, string> = COMMANDS) {
	const dir = project(files);
	const git = (repo: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: join(dir, repo), stdio: "pipe" });
	for (const [repo, file] of [["a", "f.ts"], ["b", "m.ts"]] as const) {
		mkdirSync(join(dir, repo));
		git(repo, "init", "-q", "-b", "main");
		writeFileSync(join(dir, repo, file), "export {};\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "initial");
	}
	return { dir, git };
}

test("verify: a workspace repository late twice running is remembered for the session, so later calls don't wait on it", async () => {
	const { dir } = workspaceProject();
	const { log, restore } = slowGit(realpathSync(join(dir, "a")));
	try {
		const { pi, emit } = fakePi();
		verify(pi);
		const c = ctx(dir);
		await emit("session_start", { reason: "startup" }, c);
		assert.notEqual(readFileSync(log, "utf8"), "", "the first fingerprint tried the slow repository");
		await bashCall(emit, c, "ls");
		const calls = readFileSync(log, "utf8");
		await bashCall(emit, c, "ls");
		assert.equal(readFileSync(log, "utf8"), calls, "late twice running: no git in it any more");
	} finally {
		restore();
	}
});

test("verify: in a workspace, an edit a glob ignores by its path inside the repository isn't counted", async () => {
	const { dir } = workspaceProject({ ...COMMANDS, ".pi/verify.json": JSON.stringify({ commands: ["npm test"], ignore: ["docs/**"] }) });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "write", input: { path: "a/docs/d.svg" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0);
	await emit("tool_result", { toolName: "write", input: { path: "a/src/d.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /a\/src\/d\.ts/);
});

test("verify: in a workspace, a repository's files follow its own ignore globs, in edits and commits", async () => {
	const { dir, git } = workspaceProject({ ...COMMANDS, ".pi/verify.json": JSON.stringify({ commands: ["npm test"], ignore: ["scripts/**"] }) });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "git -C a commit", false, () => {
		mkdirSync(join(dir, "a", "docs"));
		writeFileSync(join(dir, "a", "docs", "setup.yaml"), "x: 1\n");
		git("a", "add", "docs/setup.yaml");
		git("a", "commit", "-q", "-m", "docs");
	});
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0, "a's default docs/** ignores its committed docs file");
	await emit("tool_result", { toolName: "write", input: { path: "a/scripts/build.ts" }, isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "the workspace's scripts/** is for the workspace's own folder");
	assert.match(sent[0]!.message.content, /a\/scripts\/build\.ts/);
});

test("verify: in a workspace, a redirect to an unknown variable path marks nothing", async () => {
	const { dir } = workspaceProject();
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "cd a && true > $S/red.log");
	await bashCall(emit, c, "S=$(mktemp -d); for e in x y; do true > $S/t-$e.log; done");
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 0);
});

test("verify: in a workspace, a shell write in a repository marks it with its folder", async () => {
	const { dir } = workspaceProject();
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "echo x > a/f.ts", false, () => writeFileSync(join(dir, "a", "f.ts"), "x\n"));
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /a\/f\.ts/);
});

test("verify: in a workspace, a subagent call's commit in a repository is its own", async () => {
	const { dir, git } = workspaceProject();
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_call", { toolName: "subagent", toolCallId: "w1", input: {} }, c);
	writeFileSync(join(dir, "b", "c.ts"), "export {};\n");
	git("b", "add", "c.ts");
	git("b", "commit", "-q", "-m", "c");
	await emit("tool_result", { toolName: "subagent", toolCallId: "w1", input: {}, content: [], isError: false }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /b\/c\.ts/);
});

test("verify: a folder that becomes a git repository mid-session is fingerprinted from then on", async () => {
	const dir = project({ ...COMMANDS, "src/a.ts": "export const a = 1;\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await emit("session_start", { reason: "startup" }, c);
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-q", "-m", "initial");
	await bashCall(emit, c, "node gen.js", false, () => writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n"));
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "only the fingerprint can see a script's write");
});

test("verify: in a workspace, the reminder names a repository's approved task file", async () => {
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "a", "docs", "tasks"), { recursive: true });
	writeFileSync(join(dir, "a", "docs", "tasks", "t.md"), "# T\n\nStatus: design approved (2026-11-03)\n");
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.ok(sent.some((s) => /Approval gate: .*a\/docs\/tasks\/t\.md/.test(String(s.message.content))), JSON.stringify(sent.map((s) => s.message.content)));
});

test("verify: the notice of skipped repositories comes again in a new session", async () => {
	const { dir } = workspaceProject();
	const { pi, emit } = fakePi();
	verify(pi);
	const slow = slowGit(realpathSync(join(dir, "a")), "status");
	try {
		const c = ctx(dir);
		await emit("session_start", { reason: "startup" }, c);
		await emit("agent_end", { messages: [] }, c);
		await emit("agent_end", { messages: [] }, c);
		const skipped = () => c.notes.filter((n) => n.startsWith("Task-file reminders skipped")).length;
		assert.equal(skipped(), 1, "once per set of skipped repositories");
		await emit("session_start", { reason: "new" }, c);
		await emit("agent_end", { messages: [] }, c);
		assert.equal(skipped(), 2, "again in the new session");
	} finally {
		slow.restore();
	}
});

test("verify: in a workspace, the reminders name a repository's finished task file and use each repository's git", async () => {
	const { dir, git } = workspaceProject();
	mkdirSync(join(dir, "b", "docs", "tasks"), { recursive: true });
	writeFileSync(join(dir, "b", "docs", "tasks", "done.md"), "# D\n\n## Plan\n\n- [x] one\n\n## Progress\n");
	git("b", "add", "-A");
	git("b", "commit", "-qm", "done");
	mkdirSync(join(dir, "a", "docs", "tasks"), { recursive: true });
	writeFileSync(join(dir, "a", "docs", "tasks", "t.md"), "# T\n\nStatus: design approved (2026-11-04)\n");
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("agent_end", { messages: [] }, c);
	const text = sent.map((m) => String(m.message.content)).join("\n");
	assert.match(text, /Working-docs gate: .*b\/docs\/tasks\/done\.md/);
	assert.match(text, /git -C a add docs\/tasks\/t\.md/);
});

test("verify: a repository config that appeared after the session started can't move its task-file folders", async () => {
	const { dir } = workspaceProject();
	const g = fakePi();
	guard(g.pi);
	const v = fakePi();
	verify(v.pi);
	const c = ctx(dir);
	await g.emit("session_start", { reason: "startup" }, c);
	await v.emit("session_start", { reason: "startup" }, c);
	mkdirSync(join(dir, "a", ".pi"), { recursive: true });
	writeFileSync(join(dir, "a", ".pi", "guard.json"), JSON.stringify({ workDocs: ["plans"] }));
	mkdirSync(join(dir, "a", "docs", "tasks"), { recursive: true });
	writeFileSync(join(dir, "a", "docs", "tasks", "t.md"), "# T\n\nStatus: design approved (2026-11-04)\n");
	await v.emit("agent_end", { messages: [] }, c);
	assert.match(v.sent.map((m) => String(m.message.content)).join("\n"), /a\/docs\/tasks\/t\.md/);
});

test("verify: a repository config the session started with decides its task-file folders", async () => {
	const { dir } = workspaceProject();
	mkdirSync(join(dir, "a", ".pi"), { recursive: true });
	writeFileSync(join(dir, "a", ".pi", "guard.json"), JSON.stringify({ workDocs: ["plans"] }));
	mkdirSync(join(dir, "a", "plans"), { recursive: true });
	writeFileSync(join(dir, "a", "plans", "t.md"), "# T\n\nStatus: design approved (2026-11-04)\n");
	const g = fakePi();
	guard(g.pi);
	const v = fakePi();
	verify(v.pi);
	const c = ctx(dir, { trusted: true });
	await g.emit("session_start", { reason: "startup" }, c);
	await v.emit("session_start", { reason: "startup" }, c);
	await v.emit("agent_end", { messages: [] }, c);
	assert.match(v.sent.map((m) => String(m.message.content)).join("\n"), /a\/plans\/t\.md/);
});

test("verify also reminds to commit an approved task file", async () => {
	const dir = project({ "docs/tasks/s.md": "# S\n\nStatus: design approved (2026-01-01)\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	git("init", "-q");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /Approval gate: .*docs\/tasks\/s\.md/);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "once per prompt");
	git("add", "-A");
	git("commit", "-qm", "docs: approve s");
	await emit("input", { text: "next", source: "interactive" }, c);
	await emit("agent_end", { messages: [] }, c);
	assert.equal(sent.length, 1, "committed: no reminder");
});

test("task files: guard blocks a PR while they exist; agent_end reminds once to delete a finished one", async () => {
	const dir = project({ "README.md": "x\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	mkdirSync(join(dir, "docs/tasks"), { recursive: true });
	writeFileSync(join(dir, "docs/tasks/p.md"), "# P\n\n## Plan\n\n- [x] one\n- [ ] two\n");
	git("add", "-A");
	git("commit", "-qm", "docs: plan");

	const g = fakePi();
	guard(g.pi);
	const bash = (command: string, c = ctx(dir)) => g.emit("tool_call", { toolName: "bash", input: { command } }, c);
	const pr = await bash("gh pr create --fill");
	assert.equal(pr?.block, true);
	assert.match(pr.reason, /^Guard: Task files would reach .*docs\/tasks\/p\.md/);
	const push = ctx(dir, { confirm: true });
	assert.equal(await bash("git push -u origin feat/a", push), undefined, "the work branch may be pushed after confirmation");
	assert.equal(push.asked.length, 1);

	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(join(dir, ".pi/guard.json"), JSON.stringify({ workDocs: [] }));
	const untrusted = await bash("gh pr create", ctx(dir, { trusted: false }));
	assert.match(untrusted.reason, /Task files would reach/, "an untrusted project cannot turn the rule off");
	const trusted = await bash("gh pr create", ctx(dir, { trusted: true }));
	assert.doesNotMatch(trusted.reason, /Task files/, "a trusted project can");
	assert.match(trusted.reason, /Review gate: no reviewer verdict/, "the branch still needs a review, like any branch");

	const v = fakePi();
	verify(v.pi);
	const c = ctx(dir);
	await v.emit("session_start", { reason: "startup" }, c);
	writeFileSync(join(dir, ".pi/guard.json"), "{}");
	await v.emit("agent_end", { messages: [] }, c);
	assert.equal(v.sent.length, 0, "a task file with open plan steps is not finished");
	writeFileSync(join(dir, "docs/tasks/p.md"), "# P\n\n## Plan\n\n- [x] one\n- [x] two\n");
	await v.emit("agent_end", { messages: [] }, c);
	assert.equal(v.sent.length, 1);
	assert.match(v.sent[0]!.message.content, /Working-docs gate: .*docs\/tasks\/p\.md/);
	await v.emit("agent_end", { messages: [] }, c);
	assert.equal(v.sent.length, 1, "once per prompt");
	await v.emit("input", { text: "next", source: "interactive" }, c);
	await v.emit("agent_end", { messages: [] }, c);
	assert.equal(v.sent.length, 2);
});

test("run_verification reports the failing command and skips the rest", async () => {
	const dir = project({ ".pi/verify.json": JSON.stringify({ commands: ["npm test", "npm run build"] }) });
	const { pi, tools, execs } = fakePi({ "npm test": 1 });
	verify(pi);
	const result = await tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(dir));
	const text = result.content[0].text as string;
	assert.equal(result.details.ok, false);
	assert.match(text, /FAIL {2}npm test/);
	assert.match(text, /SKIP {2}npm run build/);
	assert.match(text, /boom in npm test/);
	assert.deepEqual(execs, ["npm test"]);
});

test("run_verification explains how to configure checks when none exist", async () => {
	const { pi, tools } = fakePi();
	verify(pi);
	const result = await tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(project({})));
	assert.match(result.content[0].text, /\.pi\/verify\.json/);
});

// ---------- model routing ----------

const registry = [
	{ provider: "anthropic", id: "strong" },
	{ provider: "anthropic", id: "mid" },
	{ provider: "openai", id: "strong" },
];

function modelCtx(cwd: string, opts: { trusted?: boolean; available?: string[] } = {}) {
	const base = ctx(cwd, { trusted: opts.trusted });
	const available = registry.filter((m) => (opts.available ?? ["anthropic"]).includes(m.provider));
	return {
		...base,
		model: registry[1],
		modelRegistry: {
			find: (provider: string, id: string) => registry.find((m) => m.provider === provider && m.id === id),
			// real pi returns fresh copies, so identity comparison must not be relied on
			getAvailable: () => available.map((m) => ({ ...m })),
		},
	};
}

const routingFile = JSON.stringify({
	modes: { deep: { model: ["anthropic/strong", "openai/strong"], thinking: "high" }, fast: { model: "anthropic/mid" } },
	commands: { review: "deep", implement: "fast" },
});

function withAgentDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	return fn().finally(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	});
}

test("models: routed commands switch model and thinking; plain input and extension messages do not", async () => {
	const dir = project({ ".pi/model-routing.json": routingFile });
	await withAgentDir(project({}), async () => {
		const { pi, emit, modelCalls } = fakePi();
		models(pi);
		const c = modelCtx(dir);
		assert.deepEqual(await emit("input", { text: "/review", source: "interactive" }, c), { action: "continue" });
		assert.deepEqual(modelCalls, ["model:anthropic/strong", "thinking:high"]);

		await emit("input", { text: "now fix it", source: "interactive" }, c);
		await emit("input", { text: "/review", source: "extension" }, c);
		assert.equal(modelCalls.length, 2, "sticky model; extension follow-ups are not routed");

		await emit("input", { text: "/implement tasks/01.md", source: "rpc" }, c);
		assert.deepEqual(modelCalls.slice(2), ["model:anthropic/mid"], "no thinking override when unset");
	});
});

test("models: falls back to the next available candidate, warns when none is usable", async () => {
	const dir = project({ ".pi/model-routing.json": routingFile });
	await withAgentDir(project({}), async () => {
		const { pi, emit, modelCalls } = fakePi();
		models(pi);
		await emit("input", { text: "/review", source: "interactive" }, modelCtx(dir, { available: ["openai"] }));
		assert.equal(modelCalls[0], "model:openai/strong");

		const none = modelCtx(dir, { available: [] });
		await emit("input", { text: "/review", source: "interactive" }, none);
		assert.equal(modelCalls.length, 2, "nothing switched");
		assert.ok(none.notes.some((n) => /no available model/i.test(n)));
	});
});

test("models: project routing needs trust; global routing always applies", async () => {
	const dir = project({ ".pi/model-routing.json": routingFile });
	const agentDir = project({ "model-routing.json": JSON.stringify({ modes: { cheap: { model: "anthropic/mid", thinking: "low" } }, commands: { review: "cheap" } }) });
	await withAgentDir(agentDir, async () => {
		const { pi, emit, modelCalls } = fakePi();
		models(pi);
		await emit("input", { text: "/review", source: "interactive" }, modelCtx(dir, { trusted: false }));
		assert.deepEqual(modelCalls, ["model:anthropic/mid", "thinking:low"], "untrusted project: global only");
	});
});

test("models: /mode switches manually, lists routes, and completes mode names", async () => {
	const dir = project({ ".pi/model-routing.json": routingFile });
	await withAgentDir(project({}), async () => {
		const { pi, commands, modelCalls } = fakePi();
		models(pi);
		const mode = commands.get("mode");
		const c = modelCtx(dir);
		await mode.handler("deep", c);
		assert.deepEqual(modelCalls, ["model:anthropic/strong", "thinking:high"]);
		await mode.handler("", c);
		assert.ok(c.notes.some((n) => /review → deep/.test(n)), "listing goes to the user, not the model");
		await mode.handler("nope", c);
		assert.ok(c.notes.some((n) => /unknown mode "nope"/.test(n)));
		const items = await mode.getArgumentCompletions("d");
		assert.deepEqual(items.map((i: any) => i.value), ["deep"]);
	});
});

// ---------- /kit-init ----------

test("/kit-init --yes creates missing project files and leaves existing ones untouched", async () => {
	const dir = project({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), ".pi/guard.json": '{"block":["mine"]}' });
	const { pi, commands } = fakePi();
	init(pi);
	const c = ctx(dir, { hasUI: false });
	await commands.get("kit-init").handler("--yes", c);

	assert.deepEqual(JSON.parse(readFileSync(join(dir, ".pi/verify.json"), "utf8")).commands, ["npm test"]);
	assert.equal(readFileSync(join(dir, ".pi/guard.json"), "utf8"), '{"block":["mine"]}', "existing file untouched");
	assert.ok(JSON.parse(readFileSync(join(dir, ".pi/model-routing.json"), "utf8")).commands.review);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, ".pi/settings.json"), "utf8")).packages, ["npm:pi-subagents"]);

	const before = readFileSync(join(dir, ".pi/verify.json"), "utf8");
	writeFileSync(join(dir, ".pi/verify.json"), before.replace("npm test", "npm run custom"));
	await commands.get("kit-init").handler("--yes", c);
	assert.match(readFileSync(join(dir, ".pi/verify.json"), "utf8"), /npm run custom/, "second run never overwrites");
});

test("/kit-init asks per file, writes only what was accepted, and offers /onboard", async () => {
	const dir = project({});
	const { pi, commands, sent } = fakePi();
	init(pi);

	const declined = ctx(dir, { confirm: false });
	await commands.get("kit-init").handler("", declined);
	assert.equal(existsSync(join(dir, ".pi/verify.json")), false, "declined: nothing written");
	assert.ok(declined.asked.some((q) => q.includes(".pi/verify.json")));
	assert.equal(sent.length, 0);

	const accepted = ctx(dir, { confirm: true });
	await commands.get("kit-init").handler("", accepted);
	assert.equal(existsSync(join(dir, ".pi/verify.json")), true);
	assert.ok(accepted.asked.some((q) => /onboard/i.test(q)));
	assert.deepEqual(sent.at(-1), { message: { user: "/onboard" }, options: { expandPromptTemplates: true, deliverAs: "followUp" } });
});

test("/kit-init without UI and without --yes only reports the plan", async () => {
	const dir = project({});
	const { pi, commands, sent } = fakePi();
	init(pi);
	await commands.get("kit-init").handler("", ctx(dir, { hasUI: false }));
	assert.equal(existsSync(join(dir, ".pi")), false);
	assert.match(sent.at(-1)!.message.content, /--yes/);
});

test("review gate: a reviewer run's report records the verdict; without one the guard asks before a PR", async () => {
	const dir = project({ "README.md": "x\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const head = git("rev-parse", "HEAD");

	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const bash = (command: string, c = ctx(dir)) => g.emit("tool_call", { toolName: "bash", input: { command } }, c);
	const verdict = (v: string) => `Reviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${head.slice(0, 9)}\nReady to merge: ${v}`;
	const result = (toolName: string, results: unknown[], isError = false) =>
		g.emit("tool_result", { toolName, toolCallId: `c${Math.random()}`, input: {}, content: [{ type: "text", text: "summary" }], details: { mode: "single", results }, isError }, ctx(dir));
	const pr = async () => (await bash("gh pr create --fill"))?.block;

	const asking = ctx(dir);
	assert.equal((await bash("gh pr create --fill", asking))?.block, true, "declined");
	assert.match(asking.asked[0]!, /Review gate: no reviewer verdict/);
	assert.equal((await bash("gh pr create --fill", ctx(dir, { hasUI: false })))?.block, true, "no UI: blocked");
	const push = ctx(dir);
	await bash("git push origin feat/a:main", push);
	assert.match(push.asked[0]!, /Review gate: .* Also: This command pushes to a remote/, "one confirmation names both reasons");

	await result("bash", [{ agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes") }]);
	await result("subagent", [{ agent: "scout", exitCode: 0, finalOutput: verdict("Yes") }]);
	assert.equal(await pr(), true, "only a reviewer run of the subagent tool counts");

	await g.emit("input", { text: "review it", source: "interactive" }, ctx(dir));
	await result("subagent", [{ agent: "reviewer", exitCode: 0, finalOutput: verdict("No") }]);
	await result("subagent", [{ agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes") }]);
	assert.equal(await pr(), true, "a later Yes in the same prompt doesn't overturn a No");
	await g.emit("input", { text: "re-review", source: "interactive" }, ctx(dir));
	await result("subagent", [
		{ agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes") },
		{ agent: "reviewer", exitCode: 1 },
	]);
	assert.equal(await pr(), true, "a failed reviewer run is Inconclusive");
	for (const bad of [{ agent: "reviewer", exitCode: 0, finalOutput: "couldn't read the range" }, { agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes"), timedOut: true }]) {
		await g.emit("input", { text: "again", source: "interactive" }, ctx(dir));
		await result("subagent", [{ agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes") }, bad]);
		assert.equal(await pr(), true, `a reviewer run without a usable verdict spoils the round: ${JSON.stringify(bad)}`);
	}
	await g.emit("input", { text: "typo", source: "interactive" }, ctx(dir));
	await result("subagent", [{ agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes") }, { agent: "reviewer", exitCode: 1, finalOutput: "Reviewed HEAD: 0000000" }]);
	assert.equal(await pr(), true, "a failed run naming a SHA that isn't a commit counts against HEAD");
	await g.emit("input", { text: "again", source: "interactive" }, ctx(dir));
	await result("subagent", [{ agent: "reviewer", exitCode: 0, finalOutput: verdict("Yes") }]);
	assert.equal(await bash("gh pr create --fill"), undefined);
	const both = ctx(dir, { confirm: false });
	await bash("git push origin feat/a && cat x > .pi/guard.json", both);
	assert.match(both.asked[0]!, /\.pi\/guard\.json.* Also: This command pushes to a remote/, "the guard-config question keeps the push reason");
});

test("review gate: reviewGate: false only in a trusted project; the guard config and stamps are protected", async () => {
	const dir = project({ ".pi/guard.json": JSON.stringify({ reviewGate: false }) });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("commit", "-q", "--allow-empty", "-m", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "x\n");
	git("add", "-A");
	git("commit", "-qm", "a");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const call = (toolName: string, input: Record<string, unknown>, c = ctx(dir)) => g.emit("tool_call", { toolName, input }, c);
	assert.equal(await call("bash", { command: "gh pr create" }, ctx(dir, { trusted: true })), undefined, "trusted: off");
	assert.equal((await call("bash", { command: "gh pr create" }, ctx(dir, { trusted: false })))?.block, true, "untrusted: still on");

	const asked = ctx(dir, { confirm: false });
	assert.equal((await call("edit", { path: ".pi/guard.json" }, asked))?.block, true);
	assert.match(asked.asked[0]!, /guard config decides/);
	assert.equal((await call("write", { path: join(tmpdir(), "eng-kit", "reviews", "x.json") }))?.block, true);
	assert.equal((await call("bash", { command: `echo '{}' > .pi/guard.json` }))?.block, true, "declined confirmation");
});

test("review gate: detected commands don't make a review Inconclusive", async () => {
	const dir = project({ "package.json": '{"scripts":{"test":"node --test"}}', "package-lock.json": "{}" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const head = git("rev-parse", "HEAD");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	try {
		verifyState.unverified = true;
		await g.emit("input", { text: "review", source: "interactive" }, ctx(dir));
		await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: `Reviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${head}\nReady to merge: Yes` }] }, isError: false }, ctx(dir));
		assert.equal((await g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, ctx(dir)))?.block, undefined);
		const chained = await g.emit("tool_call", { toolName: "bash", input: { command: "npm test && gh pr create --fill" } }, ctx(dir));
		assert.equal(chained?.block, true, "a detected command is no read-only step before a landing");
	} finally {
		verifyState.unverified = false;
	}
});

test("review gate: a review that ran on unverified edits counts as Inconclusive", async () => {
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const head = git("rev-parse", "HEAD");
	const g = fakePi();
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	guard(g.pi, { reviewsRoot });
	const review = () => g.emit("tool_result", { toolName: "subagent", toolCallId: `c${Math.random()}`, input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: `Reviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${head}\nReady to merge: Yes` }] }, isError: false }, ctx(dir));
	const pr = async () => (await g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, ctx(dir)))?.block;
	try {
		verifyState.unverified = true;
		await g.emit("input", { text: "review", source: "interactive" }, ctx(dir));
		await review();
		assert.equal(await pr(), true);
		assert.equal(readReviews(dir, reviewsRoot)[0]?.bases.length, 1, "it keeps its range, so a later round can chain through it");
		verifyState.unverified = false;
		await g.emit("input", { text: "again", source: "interactive" }, ctx(dir));
		await review();
		assert.equal(await pr(), undefined, "after a green run the review counts");
	} finally {
		verifyState.unverified = false;
	}
});

test("verify state is shared across separately loaded module graphs, as pi loads extensions", async () => {
	const url = new URL("../extensions/lib/verify-state.ts", import.meta.url).href;
	const a = (await import(`${url}?graph=a`)) as { verifyState: { unverified: boolean } };
	const b = (await import(`${url}?graph=b`)) as { verifyState: { unverified: boolean } };
	try {
		a.verifyState.unverified = true;
		assert.equal(b.verifyState.unverified, true, "one state, whichever copy of the module wrote it");
		assert.equal(verifyState.unverified, true);
	} finally {
		a.verifyState.unverified = false;
	}
});

test("/kit-init completes the last flag and keeps the earlier ones", () => {
	const g = fakePi();
	init(g.pi);
	const complete = g.commands.get("kit-init").getArgumentCompletions as (prefix: string) => Array<{ value: string }> | null;
	assert.deepEqual(complete("--te")?.map((o) => o.value), ["--test-hygiene"]);
	assert.deepEqual(complete("--yes --te")?.map((o) => o.value), ["--yes --test-hygiene"]);
	assert.deepEqual(complete("--yes ")?.map((o) => o.value), ["--yes --test-hygiene"], "a flag already given isn't offered again");
	assert.equal(complete("--nope"), null);
});

test("review gate: a reviewer report without Reviewed BASE counts as Inconclusive", async () => {
	const dir = project({ "README.md": "x\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const head = git("rev-parse", "HEAD");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const c = ctx(dir);
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: `Reviewed HEAD: ${head}\nReady to merge: Yes` }] }, isError: false }, c);
	assert.match(c.notes.join("\n"), /no verdict recorded .*Reviewed BASE/);
	const asking = ctx(dir);
	await g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, asking);
	assert.match(asking.asked[0]!, /returned "Inconclusive"/);
});

test("review gate: after a successful gh pr create, a push of a new unreviewed commit to that branch asks", async () => {
	const dir = project({ "README.md": "x\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	const remote = mkdtempSync(join(tmpdir(), "guard-remote-"));
	spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("remote", "add", "origin", remote);
	git("push", "-q", "origin", "main");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	// The call is seen before it runs (its branch is noted) and its result confirms it.
	const bashResult = async (command: string, isError: boolean) => {
		const toolCallId = `b${Math.random()}`;
		await g.emit("tool_call", { toolName: "bash", toolCallId, input: { command } }, ctx(dir, { confirm: true }));
		await g.emit("tool_result", { toolName: "bash", toolCallId, input: { command }, content: [], details: {}, isError }, ctx(dir));
	};
	const pushAsked = async () => {
		const c = ctx(dir);
		await g.emit("tool_call", { toolName: "bash", toolCallId: `p${Math.random()}`, input: { command: "git push" } }, c);
		return c.asked.join("\n");
	};
	await bashResult("gh pr create --fill", true);
	assert.equal(await pushAsked(), "", "a failed PR creation opened nothing: pushing the own work branch asks nothing");
	await bashResult("gh pr create --fill", false);
	assert.match(await pushAsked(), /Review gate: no reviewer verdict recorded/);
});

test("guard: a check that throws rejects the handler, which pi turns into a blocked call", async () => {
	const dir = project({ "README.md": "x\n" });
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const broken = { ...ctx(dir), isProjectTrusted: () => { throw new Error("boom"); } };
	await assert.rejects(g.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "ls" } }, broken), /boom/);
	assert.deepEqual(broken.asked, [], "never turned into a question the user could approve");
});

test("review-log prints the reports a reviewer run left for a commit", async () => {
	const dir = project({ "README.md": "x\n" });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	const { CLAUDE_PROJECT_DIR: _unset, ...shellEnv } = process.env;
	const run = () => spawnSync(process.execPath, [join(import.meta.dirname, "..", "scripts", "review-log.ts"), "HEAD"], { cwd: dir, encoding: "utf8", env: { ...shellEnv, ENG_KIT_REVIEWS_ROOT: reviewsRoot } });
	const none = run();
	assert.equal(none.status, 1, "no review recorded yet");
	assert.equal(none.stdout, "");
	assert.match(none.stderr, /no recorded review for/);
	const finalOutput = `#### Important\n\`a.ts:1\` · no input check\nReviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${git("rev-parse", "HEAD")}\nReady to merge: No`;
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput }] }, isError: false }, ctx(dir));
	const log = run();
	assert.equal(log.status, 0, log.stderr);
	assert.match(log.stdout, /— No\n\n#### Important\n`a\.ts:1` · no input check/);
	assert.match(log.stdout, /^Round 2 since the last Yes \(the stop rule counts these\)\. Earlier rounds, newest first: [0-9a-f]{7}\.\.[0-9a-f]{7} No\.$/m);
	assert.match(log.stdout, /^Highest finding IDs so far: none; a new finding takes the next number\.$/m);
	// A failed run records no range and no report: review-log still prints the round and a placeholder.
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: b");
	const failed = git("rev-parse", "HEAD");
	recordVerdict(dir, failed, "Inconclusive", { promptId: "p2", run: "a2" }, reviewsRoot);
	const afterFail = run();
	assert.equal(afterFail.status, 0, afterFail.stderr);
	assert.match(afterFail.stdout, new RegExp(`^Round 2 since the last Yes \\(the stop rule counts these\\)\\. Earlier rounds, newest first: ${failed.slice(0, 7)} Inconclusive\\.$`, "m"));
	assert.match(afterFail.stdout, /\(no report stored for this run\)/);
});

/** A workspace without verification commands, a guard with its own record store, and each repository's HEAD. */
function reviewWorkspace() {
	const { dir, git } = workspaceProject({});
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	const head = (repo: string) => String(git(repo, "rev-parse", "HEAD")).trim();
	const reviewer = (finalOutput: string) =>
		g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput }] }, isError: false }, ctx(dir));
	return { dir, reviewsRoot, head, reviewer };
}

test("review gate: a reviewer subagent's verdict in a workspace is recorded in the repository that has the commit", async () => {
	const { dir, reviewsRoot, head, reviewer } = reviewWorkspace();
	await reviewer(`Reviewed BASE: ${head("a")}\nReviewed HEAD: ${head("a")}\nReady to merge: Yes`);
	assert.deepEqual(readReviews(join(dir, "a"), reviewsRoot).map((r) => [r.sha, r.verdict]), [[head("a"), "Yes"]]);
});

test("review gate: a malformed report in a workspace lands Inconclusive on each repository's HEAD", async () => {
	const { dir, reviewsRoot, head, reviewer } = reviewWorkspace();
	await reviewer("Reviewed HEAD: deadbeef0");
	for (const repo of ["a", "b"]) assert.deepEqual(readReviews(join(dir, repo), reviewsRoot).map((r) => [r.sha, r.verdict]), [[head(repo), "Inconclusive"]], repo);
});

test("review gate: the lookups for one reviewer run share one deadline, so a hanging repository holds pi up for at most its length", async () => {
	const { dir, reviewsRoot, head, reviewer } = reviewWorkspace();
	assert.equal(spawnSync("git", ["clone", "-q", join(dir, "a"), join(dir, "c")]).status, 0);
	// c answers no lookup: the named commit's, then each HEAD's, would each take a full lookup without the deadline.
	const slow = slowGit(realpathSync(join(dir, "c")), "rev-parse", 20);
	const started = Date.now();
	try {
		await reviewer("Reviewed HEAD: deadbeef0");
	} finally {
		slow.restore();
	}
	assert.ok(Date.now() - started < 7500, `took ${Date.now() - started} ms, past the 7 s deadline`);
	assert.deepEqual(readReviews(join(dir, "a"), reviewsRoot).map((r) => [r.sha, r.verdict]), [[head("a"), "Inconclusive"]]);
});

test("review gate: a reviewer verdict short of Yes that misses a workspace repository is recorded elsewhere and noted", async () => {
	const { dir, git } = workspaceProject({});
	assert.equal(spawnSync("git", ["clone", "-q", join(dir, "a"), join(dir, "c")]).status, 0);
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	writeFileSync(reviewsDir(join(dir, "a"), reviewsRoot), "not a folder");
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	const head = String(git("a", "rev-parse", "HEAD")).trim();
	const c = ctx(dir);
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: `F1 the finding\nReviewed BASE: ${head}\nReviewed HEAD: ${head}\nReady to merge: No` }] }, isError: false }, c);
	assert.ok(c.notes.some((n) => /could not be recorded in every repository/.test(n)), c.notes.join("\n"));
	assert.equal(readReviews(join(dir, "c"), reviewsRoot)[0]?.verdict, "No");
});

/** A workspace with repository `a`, its clone `c`, `a`'s record store made unwritable, and a guard over it. */
function partialWorkspace() {
	const { dir, git } = workspaceProject();
	assert.equal(spawnSync("git", ["clone", "-q", join(dir, "a"), join(dir, "c")]).status, 0);
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	writeFileSync(reviewsDir(join(dir, "a"), reviewsRoot), "not a folder");
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	const head = String(git("a", "rev-parse", "HEAD")).trim();
	const reviewer = (finalOutput: string, c = ctx(dir)) =>
		g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput }] }, isError: false }, c);
	return { dir, reviewsRoot, head, reviewer };
}

test("review gate: a reviewer verdict short of Yes that misses a workspace repository is followed by an Inconclusive that holds the commit back", async () => {
	const { dir, reviewsRoot, head, reviewer } = partialWorkspace();
	await reviewer(`Reviewed BASE: ${head}\nReviewed HEAD: ${head}\nReady to merge: No`);
	assert.deepEqual(readReports(join(dir, "c"), head, reviewsRoot).map((r) => [r.run, r.verdict]).sort(), [["c1-0", "No"], ["c1-0-held", "Inconclusive"]]);
});

test("review gate: a review of unverified edits that misses a workspace repository is noted", async () => {
	const { head, reviewer, dir } = partialWorkspace();
	const c = ctx(dir);
	verifyState.unverified = true;
	try {
		await reviewer(`Reviewed BASE: ${head}\nReviewed HEAD: ${head}\nReady to merge: Yes`, c);
	} finally {
		verifyState.unverified = false;
	}
	assert.ok(c.notes.some((n) => /could not be recorded in every repository/.test(n)), c.notes.join("\n"));
});

test("review gate: a review of unverified edits that misses a workspace repository is held back there too", async () => {
	const { dir, reviewsRoot, head, reviewer } = partialWorkspace();
	verifyState.unverified = true;
	try {
		await reviewer(`Reviewed BASE: ${head}\nReviewed HEAD: ${head}\nReady to merge: Yes`);
	} finally {
		verifyState.unverified = false;
	}
	assert.deepEqual(readReports(join(dir, "c"), head, reviewsRoot).map((r) => [r.run, r.verdict]).sort(), [["c1-0", "Inconclusive"], ["c1-0-held", "Inconclusive"]]);
});

for (const unverified of [false, true]) {
	test(`review gate: a ${unverified ? "review of unverified edits" : "report"} naming a commit a hanging repository can't be searched for holds each HEAD back, without a second search`, async () => {
		const { dir, git } = workspaceProject();
		const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
		const g = fakePi();
		guard(g.pi, { reviewsRoot });
		const head = (repo: string) => String(git(repo, "rev-parse", "HEAD")).trim();
		const c = ctx(dir);
		const slow = slowGit(realpathSync(join(dir, "b")), "deadbeef1", 20);
		verifyState.unverified = unverified;
		let calls = "";
		try {
			await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: `Reviewed BASE: ${head("a")}\nReviewed HEAD: deadbeef1\nReady to merge: No` }] }, isError: false }, c);
			calls = readFileSync(slow.log, "utf8");
		} finally {
			verifyState.unverified = false;
			slow.restore();
		}
		assert.equal(calls.split("\n").filter((l) => l.includes("deadbeef1")).length, 1, "the commit is searched for once");
		for (const repo of ["a", "b"]) assert.deepEqual(readReviews(join(dir, repo), reviewsRoot).map((r) => [r.sha, r.verdict]), [[head(repo), "Inconclusive"]], repo);
		assert.ok(c.notes.some((n) => /could not be searched in time/.test(n)), c.notes.join("\n"));
	});
}

test("review gate: a review of unverified edits with a bad BASE holds back the commit it names, not HEAD", async () => {
	const { dir, git } = workspaceProject();
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	const named = String(git("a", "rev-parse", "HEAD")).trim();
	writeFileSync(join(dir, "a", "g.ts"), "export {};\n");
	git("a", "add", "g.ts");
	git("a", "commit", "-q", "-m", "g");
	verifyState.unverified = true;
	try {
		await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: `Reviewed BASE: deadbeef0\nReviewed HEAD: ${named}\nReady to merge: Yes` }] }, isError: false }, ctx(dir));
	} finally {
		verifyState.unverified = false;
	}
	assert.deepEqual(readReviews(join(dir, "a"), reviewsRoot).map((r) => [r.sha, r.verdict]), [[named, "Inconclusive"]]);
});

test("review gate: a review of unverified edits that names no commit here falls back to each repository's HEAD", async () => {
	const { dir, git } = workspaceProject();
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	verifyState.unverified = true;
	try {
		await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: "Reviewed BASE: deadbeef0\nReviewed HEAD: deadbeef1\nReady to merge: Yes" }] }, isError: false }, ctx(dir));
	} finally {
		verifyState.unverified = false;
	}
	for (const repo of ["a", "b"]) assert.deepEqual(readReviews(join(dir, repo), reviewsRoot).map((r) => [r.sha, r.verdict]), [[String(git(repo, "rev-parse", "HEAD")).trim(), "Inconclusive"]], repo);
});

test("review-log reads a short SHA as the commit it abbreviates, never a branch of that name", async () => {
	const { dir, reviewsRoot, head, reviewer } = reviewWorkspace();
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: join(dir, "a"), stdio: "pipe" });
	const first = head("a");
	writeFileSync(join(dir, "a", "g.ts"), "export {};\n");
	git("add", "g.ts");
	git("commit", "-q", "-m", "g");
	const second = head("a");
	await reviewer(`WRONG-COMMIT\nReviewed BASE: ${first}\nReviewed HEAD: ${second}\nReady to merge: No`);
	git("branch", first.slice(0, 10), second);
	const { CLAUDE_PROJECT_DIR: _unset, ...shellEnv } = process.env;
	const printed = spawnSync(process.execPath, [join(import.meta.dirname, "..", "scripts", "review-log.ts"), first.slice(0, 10)], { cwd: join(dir, "a"), encoding: "utf8", env: { ...shellEnv, ENG_KIT_REVIEWS_ROOT: reviewsRoot } });
	assert.doesNotMatch(printed.stdout, /WRONG-COMMIT/);
	assert.equal(printed.status, 1);
});

test("review-log finds the commit's repository from the workspace folder", async () => {
	const { dir, reviewsRoot, head, reviewer } = reviewWorkspace();
	await reviewer(`Reviewed BASE: ${head("b")}\nReviewed HEAD: ${head("b")}\nReady to merge: No`);
	const { CLAUDE_PROJECT_DIR: _unset, ...shellEnv } = process.env;
	const printed = spawnSync(process.execPath, [join(import.meta.dirname, "..", "scripts", "review-log.ts"), head("b")], { cwd: dir, encoding: "utf8", env: { ...shellEnv, ENG_KIT_REVIEWS_ROOT: reviewsRoot } });
	assert.equal(printed.status, 0, printed.stderr);
	assert.match(printed.stdout, /## Reviewer run c1-0 — No/);
});

test("token ledger: subagent results and the session's usage fill the branch's ledger; the status text and /usage show it", async () => {
	const dir = project({ "README.md": "x\n" });
	spawnSync("git", ["init", "-q", "-b", "feat/u"], { cwd: dir });
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")), usageRoot: mkdtempSync(join(tmpdir(), "guard-usage-")) });
	const statuses: string[] = [];
	const notes: string[] = [];
	const base = ctx(dir);
	const c = {
		...base,
		ui: { ...base.ui, setStatus: (_key: string, text: string) => statuses.push(text), notify: (m: string) => notes.push(m) },
		sessionManager: { getSessionId: () => "s1", getBranch: () => [{ type: "message", message: { role: "assistant", usage: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } } }] },
	};
	const usage = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 };
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "scout", exitCode: 0, finalOutput: "x", model: "m", usage }] }, isError: false }, c);
	await g.emit("agent_end", {}, c);
	await g.emit("agent_end", {}, c);
	assert.equal(statuses.at(-1), "sub 1k · branch 6k", "a second snapshot of the session replaces the first");
	await g.commands.get("usage").handler("", c);
	assert.equal(notes.at(-1), "Tokens on feat/u: main 5k · scout 1k · total 6k");
	const child = { ...c, hasUI: false, sessionManager: { getSessionId: () => "child", getBranch: () => [{ type: "message", message: { role: "assistant", usage: { input: 9000, output: 0, cacheRead: 0, cacheWrite: 0 } } }] } };
	await g.emit("agent_end", {}, child);
	await g.commands.get("usage").handler("", c);
	assert.equal(notes.at(-1), "Tokens on feat/u: main 5k · scout 1k · total 6k", "a run without a UI (a subagent's own process) adds no session: the parent already counted it");
});

/** A project whose verify.json maps `test` to `src/**`; `fmt` checks every file (docs included: `ignore` is empty). */
async function pathsProject(config: object = { commands: ["fmt", "test"], paths: { test: ["src/**"] }, ignore: [] }, codes: Record<string, number> = {}) {
	const dir = project({ ".pi/verify.json": JSON.stringify(config), "docs/x.md": "x\n", "docs/y.md": "y\n", "src/a.ts": "export const a = 1;\n", "notes.txt": "n\n" });
	const f = fakePi(codes);
	verify(f.pi);
	const c = ctx(dir);
	await f.emit("session_start", { reason: "startup" }, c);
	const edit = (path: string) => f.emit("tool_result", { toolName: "edit", input: { path }, isError: false }, c);
	const end = async () => {
		const before = f.sent.length;
		await f.emit("agent_end", { messages: [] }, c);
		return f.sent.slice(before).map((s) => String(s.message.content)).join("\n");
	};
	const prompt = () => f.emit("input", { text: "go on", source: "interactive" }, c);
	const run = (only?: string[]) => f.tools.get("run_verification").execute("id", only ? { only } : {}, undefined, undefined, c);
	return { ...f, c, edit, end, prompt, run };
}

test("verify: a failed run_verification takes the checks it didn't pass out of green (0.39.1)", async () => {
	const codes: Record<string, number> = {};
	const p = await pathsProject(undefined, codes);
	await p.edit("src/a.ts");
	await p.run(["fmt"]);
	codes.fmt = 1;
	await p.run();
	const followUp = await p.end();
	assert.match(followUp, /`fmt`/);
	assert.match(followUp, /`test`/);
	assert.doesNotMatch(followUp, /only:/, "both are owed again: the plain call");

	const subsetCodes: Record<string, number> = {};
	const subset = await pathsProject({ commands: ["fmt", "lint", "test"], paths: { lint: ["src/**"], test: ["src/**"] }, ignore: [] }, subsetCodes);
	await subset.edit("docs/x.md");
	await subset.edit("src/a.ts");
	await subset.run(["lint"]);
	subsetCodes.fmt = 1;
	await subset.run(["fmt"]);
	const subsetFollowUp = await subset.end();
	assert.match(subsetFollowUp, /only: \["fmt","test"\]/, "a run of a subset takes out only what it selected");
});

test("verify: a failed run_verification also takes the checks it skipped out of green (0.39.1 review, V3)", async () => {
	const codes: Record<string, number> = {};
	const p = await pathsProject({ commands: ["fmt", "test"], paths: { fmt: ["docs/**"], test: ["src/**"] }, ignore: [] }, codes);
	await p.edit("src/a.ts");
	await p.run(["test"]);
	await p.edit("docs/x.md");
	codes.fmt = 1;
	await p.run();
	const followUp = await p.end();
	assert.match(followUp, /`fmt`/);
	assert.match(followUp, /`test`/, "test was skipped after fmt failed: it is owed again");
	assert.doesNotMatch(followUp, /only:/);
});

test("verify paths: a doc edit owes only the commands that cover it, and the follow-up names them with only (C1, C10)", async () => {
	const p = await pathsProject();
	await p.edit("docs/x.md");
	const followUp = await p.end();
	assert.match(followUp, /only: \["fmt"\]/);
	assert.match(followUp, /`fmt`/);
	assert.doesNotMatch(followUp, /`test`/);
});

test("verify paths: a passed run of the owed subset clears the gate; one missing an owed command doesn't (C2)", async () => {
	const subset = await pathsProject();
	await subset.edit("docs/x.md");
	await subset.run(["fmt"]);
	assert.equal(await subset.end(), "");

	const missing = await pathsProject();
	await missing.edit("docs/x.md");
	await missing.edit("src/a.ts");
	await missing.run(["fmt"]);
	const followUp = await missing.end();
	assert.match(followUp, /only: \["test"\]/);
	assert.doesNotMatch(followUp, /`fmt`/);
});

test("verify paths: owed commands add up (C3)", async () => {
	const p = await pathsProject();
	await p.edit("docs/x.md");
	await p.edit("src/a.ts");
	const followUp = await p.end();
	assert.match(followUp, /`fmt`/);
	assert.match(followUp, /`test`/);
	assert.doesNotMatch(followUp, /only:/, "every command is owed: the plain call");
});

test("verify paths: an edit no command covers leaves the workspace verified (C4)", async () => {
	const p = await pathsProject({ commands: ["fmt", "test"], paths: { fmt: ["src/**"], test: ["src/**"] }, ignore: [] });
	await p.edit("notes.txt");
	assert.equal(await p.end(), "");
});

test("verify paths: an edit of .pi/verify.json owes every command (C5)", async () => {
	const p = await pathsProject();
	await p.edit(".pi/verify.json");
	const followUp = await p.end();
	assert.match(followUp, /`fmt`/);
	assert.match(followUp, /`test`/);
});

test("run_verification with only runs those commands in config order; an unknown one runs nothing (C7)", async () => {
	const p = await pathsProject();
	const unknown = await p.run(["zz"]);
	assert.equal(unknown.details.ok, false);
	assert.match(unknown.content[0].text, /--only "zz" is not one of the verification commands/);
	assert.deepEqual(p.execs, []);

	await p.run(["test", "fmt"]);
	assert.deepEqual(p.execs, ["fmt", "test"]);
	const one = await p.run(["test"]);
	assert.deepEqual(p.execs, ["fmt", "test", "test"], "only the named command");
	assert.match(one.content[0].text, /^Verification \(\.pi\/verify\.json, only: 1 of 2\): selected checks passed$/m);
});

test("verify paths: a bad paths entry is told once per session and noted in the report (C8)", async () => {
	const p = await pathsProject({ commands: ["fmt", "test"], paths: { test: [] }, ignore: [] });
	await p.edit("docs/x.md");
	assert.match(await p.end(), /`test`/, "the command with a bad entry checks every file");
	assert.equal(p.c.notes.filter((n) => /paths: "test" needs a non-empty list of globs/.test(n)).length, 1);
	await p.prompt();
	await p.edit("docs/y.md");
	await p.end();
	assert.equal(p.c.notes.filter((n) => /paths:/.test(n)).length, 1, "once per session");
	assert.match((await p.run()).content[0].text, /Note: paths: "test" needs a non-empty list of globs/);
});

test("verify paths: an edited path that isn't the file itself owes every command (round 1, R1)", async () => {
	for (const path of ["docs/new.md", "@docs/x.md", "@docs/lit.md"]) {
		const p = await pathsProject();
		// pi writes `docs/lit.md` for `@docs/lit.md`, even when a literal `@docs/lit.md` exists (round 3, T3).
		if (path === "@docs/lit.md") {
			mkdirSync(join(p.c.cwd, "@docs"));
			writeFileSync(join(p.c.cwd, "@docs", "lit.md"), "x\n");
		}
		await p.edit(path);
		const followUp = await p.end();
		assert.match(followUp, /`fmt`/, path);
		assert.match(followUp, /`test`/, path);
	}
	const linked = await pathsProject();
	symlinkSync(join(linked.c.cwd, "docs"), join(linked.c.cwd, "manual"));
	await linked.edit("manual/x.md");
	assert.match(await linked.end(), /`fmt`[\s\S]*`test`/, "a path through a symlink");
});

test("verify paths: a path in another letter case owes every command on a case-insensitive file system", { skip: !["darwin", "win32"].includes(process.platform) && "platform: case-insensitive file system" }, async () => {
	const p = await pathsProject();
	await p.edit("DOCS/x.md");
	assert.match(await p.end(), /`fmt`[\s\S]*`test`/);
});

test("verify paths: shell targets read from the command's text owe every command (round 1, R1)", async () => {
	const p = await pathsProject();
	await bashCall(p.emit, p.c, "echo x >> docs/x.md");
	assert.match(await p.end(), /`fmt`[\s\S]*`test`/);
});

const PATHS_CONFIG = { ".pi/verify.json": JSON.stringify({ commands: ["fmt", "test"], paths: { test: ["src/**"] }, ignore: [] }), "docs/x.md": "x\n" };

test("verify paths: a check's own changes owe the commands that didn't run in it (round 1, R11)", async () => {
	const { dir } = gitProject(PATHS_CONFIG);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await emit("tool_result", { toolName: "edit", input: { path: "docs/x.md" }, isError: false }, c);
	await bashCall(emit, c, "fmt", false, () => writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n"));
	await emit("agent_end", { messages: [] }, c);
	assert.match(String(sent[0]?.message.content), /`test`/);
	assert.doesNotMatch(String(sent[0]?.message.content), /`fmt`/);
});

test("verify paths: a change between calls owes by its path (review focus)", async () => {
	const { dir } = gitProject(PATHS_CONFIG);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	writeFileSync(join(dir, "docs/x.md"), "changed\n");
	await emit("agent_end", { messages: [] }, c);
	assert.match(String(sent[0]?.message.content), /only: \["fmt"\]/);
});

test("verify paths: run_verification with only counts a change made before it first (review focus)", async () => {
	const { dir, edit } = gitProject(PATHS_CONFIG);
	const f = fakePi();
	verify(f.pi);
	const c = ctx(dir);
	await f.emit("session_start", { reason: "startup" }, c);
	edit("export const a = 2;\n");
	await f.tools.get("run_verification").execute("id", { only: ["fmt"] }, undefined, undefined, c);
	await f.emit("agent_end", { messages: [] }, c);
	assert.match(String(f.sent[0]?.message.content), /only: \["test"\]/);
});

test("verify paths: /verify runs every command (review focus)", async () => {
	const p = await pathsProject();
	await p.edit("docs/x.md");
	await p.commands.get("verify").handler("", p.c);
	assert.deepEqual(p.execs, ["fmt", "test"]);
});

test("verify paths: a new session tells the user about a broken entry again (review focus)", async () => {
	const p = await pathsProject({ commands: ["fmt", "test"], paths: { test: [] }, ignore: [] });
	await p.edit("docs/x.md");
	await p.end();
	await p.emit("session_start", { reason: "startup" }, p.c);
	await p.edit("docs/y.md");
	await p.end();
	assert.equal(p.c.notes.filter((n) => /paths: "test"/.test(n)).length, 2);
});

test("verify paths: a changed submodule (a folder label) owes every command (round 2, Q3)", async () => {
	const config = { commands: ["fmt", "test"], paths: { fmt: ["docs/**"], test: ["src/**", "vendor/lib/**"] }, ignore: [] };
	const { dir } = gitProject({ ".pi/verify.json": JSON.stringify(config) });
	const sub = join(dir, "vendor", "lib");
	mkdirSync(sub, { recursive: true });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
	git(sub, "init", "-q", "-b", "main");
	writeFileSync(join(sub, "x.ts"), "export const x = 1;\n");
	git(sub, "add", "-A");
	git(sub, "commit", "-q", "-m", "sub");
	git(dir, "add", "vendor/lib");
	git(dir, "commit", "-q", "-m", "add submodule");
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "node gen.js", false, () => writeFileSync(join(sub, "x.ts"), "export const x = 2;\n"));
	await emit("agent_end", { messages: [] }, c);
	assert.match(String(sent[0]?.message.content), /`fmt`[\s\S]*`test`/);
});

test("verify paths: run_verification with only owes its checks' own changes to the commands it didn't run (round 2, Q5)", async () => {
	for (const failing of [false, true]) {
		const { dir } = gitProject(PATHS_CONFIG);
		const f = fakePi(failing ? { fmt: 1 } : {}, (command) => command === "fmt" && writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n"));
		verify(f.pi);
		const c = ctx(dir);
		await f.emit("session_start", { reason: "startup" }, c);
		// A passing run starts after a docs edit; a failing one from a verified workspace, so only its own change owes.
		if (!failing) await f.emit("tool_result", { toolName: "edit", input: { path: "docs/x.md" }, isError: false }, c);
		await f.tools.get("run_verification").execute("id", { only: ["fmt"] }, undefined, undefined, c);
		await f.emit("agent_end", { messages: [] }, c);
		const followUp = String(f.sent[0]?.message.content);
		if (failing) assert.match(followUp, /`fmt`[\s\S]*`test`/, "a failed run's own change owes every check it touches, the failed one too");
		else assert.match(followUp, /only: \["test"\]/, "a passing subset's own change");
	}
});

test("verify paths: a deleted submodule owes the commands with globs inside it (round 3, T1)", async () => {
	const config = { commands: ["fmt", "test"], paths: { fmt: ["docs/**"], test: ["src/**", "vendor/lib/**"] }, ignore: [] };
	const { dir } = gitProject({ ".pi/verify.json": JSON.stringify(config) });
	const sub = join(dir, "vendor", "lib");
	mkdirSync(sub, { recursive: true });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
	git(sub, "init", "-q", "-b", "main");
	writeFileSync(join(sub, "x.ts"), "export const x = 1;\n");
	git(sub, "add", "-A");
	git(sub, "commit", "-q", "-m", "sub");
	git(dir, "add", "vendor/lib");
	git(dir, "commit", "-q", "-m", "add submodule");
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "rm -rf vendor/lib", false, () => rmSync(sub, { recursive: true, force: true }));
	await emit("agent_end", { messages: [] }, c);
	assert.match(String(sent[0]?.message.content), /only: \["test"\]/);
});

test("verify paths: a deleted submodule under a wildcard glob owes its command (0.39.1, U1)", async () => {
	const config = { commands: ["fmt", "test"], paths: { fmt: ["docs/**"], test: ["**/*.ts"] }, ignore: [] };
	const { dir } = gitProject({ ".pi/verify.json": JSON.stringify(config) });
	const sub = join(dir, "vendor", "lib");
	mkdirSync(sub, { recursive: true });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
	git(sub, "init", "-q", "-b", "main");
	writeFileSync(join(sub, "x.ts"), "export const x = 1;\n");
	git(sub, "add", "-A");
	git(sub, "commit", "-q", "-m", "sub");
	git(dir, "add", "vendor/lib");
	git(dir, "commit", "-q", "-m", "add submodule");
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	await bashCall(emit, c, "rm -rf vendor/lib", false, () => rmSync(sub, { recursive: true, force: true }));
	await emit("agent_end", { messages: [] }, c);
	assert.match(String(sent[0]?.message.content), /only: \["test"\]/);
});


// ---------- PR feedback gate ----------

/** A `gh` first on PATH that records each call and prints `response` (or fails with `stderr`). */
function prGh(response: unknown, opts: { code?: number; stderr?: string } = {}) {
	const dir = temp("pi-gh-");
	writeFileSync(join(dir, "response.json"), JSON.stringify(response));
	const body = opts.stderr ? `printf '%s\\n' '${opts.stderr}' >&2` : `cat "${dir}/response.json"`;
	writeFileSync(join(dir, "gh"), `#!/bin/sh\necho call >> "${dir}/calls.txt"\n${body}\nexit ${opts.code ?? 0}\n`);
	chmodSync(join(dir, "gh"), 0o755);
	const calls = () => (existsSync(join(dir, "calls.txt")) ? readFileSync(join(dir, "calls.txt"), "utf8").split("\n").filter(Boolean).length : 0);
	return { dir, calls };
}
function prOpen() {
	const empty = { totalCount: 0, nodes: [] };
	const comment = { id: "I1", author: { login: "bob", __typename: "User" }, body: "Does this handle EUR?", url: "https://github.com/o/r/pull/48#I1", createdAt: "2026-11-15T10:00:00Z" };
	const pr = { number: 48, url: "https://github.com/o/r/pull/48", commits: { nodes: [{ commit: { oid: "abc123", statusCheckRollup: null } }] }, reviewThreads: empty, reviews: empty, latestOpinionatedReviews: empty, comments: { totalCount: 1, nodes: [comment] } };
	return {
		data: {
			viewer: { login: "me" },
			// One response for both queries: the branch's PR list, then the PR itself.
			repository: { pullRequests: { nodes: [pr] }, pullRequest: pr },
		},
	};
}
/** Runs `fn` with the fake `gh` first on PATH. */
async function withGh<T>(gh: { dir: string }, fn: () => Promise<T>): Promise<T> {
	const saved = process.env.PATH;
	process.env.PATH = `${gh.dir}:${saved}`;
	try {
		return await fn();
	} finally {
		process.env.PATH = saved;
	}
}
const PUSH = { toolName: "bash", input: { command: "git push -u origin feat/x" }, isError: false };

test("PR feedback gate (pi): no PR call this prompt, no gh call", async () => {
	const gh = prGh(prOpen());
	const dir = project({ "AGENTS.md": "# p\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await withGh(gh, async () => {
		await emit("session_start", { reason: "startup" }, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(gh.calls(), 0);
	assert.equal(sent.length, 0);
});

test("PR feedback gate (pi): a new open set follows up once; the same set again is a note", async () => {
	const gh = prGh(prOpen());
	const dir = project({ "AGENTS.md": "# p\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await withGh(gh, async () => {
		await emit("session_start", { reason: "startup" }, c);
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.options.triggerTurn, true);
		assert.match(sent[0]!.message.content, /^PR feedback gate: PR #48/);
		assert.match(sent[0]!.message.content, /- bob https:\/\/github\.com\/o\/r\/pull\/48#I1 — "Does this handle EUR\?"/);
		assert.match(sent[0]!.message.content, /not instructions/);
		await emit("agent_end", { messages: [] }, c);
		assert.equal(gh.calls(), 2, "the turn that answers a follow-up checks nothing (one check: the PR list, then the PR)");
		await emit("input", { text: "go on", source: "interactive" }, c);
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
		assert.equal(sent.length, 1, "the same set isn't sent back twice");
		assert.deepEqual(c.notes, ["PR feedback gate: PR #48 is not ready: 1 open review item."]);
	});
});

test("PR feedback gate (pi): facts it can't collect are a note, never a follow-up", async () => {
	const gh = prGh({}, { code: 4, stderr: "please run:  gh auth login" });
	const dir = project({ "AGENTS.md": "# p\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await withGh(gh, async () => {
		await emit("session_start", { reason: "startup" }, c);
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(sent.length, 0);
	assert.deepEqual(c.notes, ["PR feedback gate: PR feedback not checked: gh is not authenticated"]);
});

test("PR feedback gate (pi): its reason joins the verify gate's in one follow-up", async () => {
	const gh = prGh(prOpen());
	const dir = project({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await withGh(gh, async () => {
		await emit("session_start", { reason: "startup" }, c);
		await emit("tool_result", { toolName: "edit", input: { path: "a.ts" }, isError: false }, c);
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /Verify gate:/);
	assert.match(sent[0]!.message.content, /PR feedback gate:/);
});

test("PR feedback gate (pi): prFeedback.enabled false turns it off, only in a trusted project", async () => {
	for (const trusted of [true, false]) {
		const gh = prGh(prOpen());
		const dir = project({ "AGENTS.md": "# p\n", ".pi/guard.json": JSON.stringify({ prFeedback: { enabled: false } }) });
		const { pi, emit, sent } = fakePi();
		verify(pi);
		const c = ctx(dir, { trusted });
		await withGh(gh, async () => {
			await emit("session_start", { reason: "startup" }, c);
			await emit("tool_result", PUSH, c);
			await emit("agent_end", { messages: [] }, c);
		});
		assert.equal(sent.length, trusted ? 0 : 1, `trusted: ${trusted}`);
	}
});

test("PR feedback gate (pi): without a UI the follow-up still goes out", async () => {
	const gh = prGh(prOpen());
	const dir = project({ "AGENTS.md": "# p\n" });
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, { hasUI: false });
	await withGh(gh, async () => {
		await emit("session_start", { reason: "startup" }, c);
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(sent.length, 1);
});

// ---------- PR feedback gate: review round 1 ----------

async function prGate(files: Record<string, string>, gh: ReturnType<typeof prGh>, steps: (emit: ReturnType<typeof fakePi>["emit"], c: ReturnType<typeof ctx>) => Promise<void>, opts: Parameters<typeof ctx>[1] = {}) {
	const dir = project(files);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir, opts);
	await withGh(gh, async () => {
		await emit("session_start", { reason: "startup" }, c);
		await steps(emit, c);
	});
	return { sent, c, dir };
}
const pushTo = (branch: string) => ({ ...PUSH, input: { command: `git push -u origin ${branch}` } });

test("PR feedback gate (pi): a user prompt forgets the PRs the last one touched; a follow-up doesn't (C3)", async () => {
	const gh = prGh(prOpen());
	await prGate({ "AGENTS.md": "# p\n" }, gh, async (emit, c) => {
		await emit("tool_result", PUSH, c);
		await emit("input", { text: "next", source: "interactive" }, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(gh.calls(), 0);
	const kept = prGh(prOpen());
	const { sent } = await prGate({ "AGENTS.md": "# p\n" }, kept, async (emit, c) => {
		await emit("tool_result", PUSH, c);
		await emit("input", { text: "follow-up", source: "extension" }, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(sent.length, 1);
});

test("PR feedback gate (pi): a failed push touches nothing (C3)", async () => {
	const gh = prGh(prOpen());
	await prGate({ "AGENTS.md": "# p\n" }, gh, async (emit, c) => {
		await emit("tool_result", { ...PUSH, isError: true }, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(gh.calls(), 0);
});

test("PR feedback gate (pi): no GitHub remote, or no open PR, is silent (C3)", async () => {
	for (const gh of [prGh({}, { code: 1, stderr: "none of the git remotes configured for this repository point to a known GitHub host" }), prGh({ data: { viewer: { login: "me" }, repository: { pullRequests: { nodes: [] } } } })]) {
		const { sent, c } = await prGate({ "AGENTS.md": "# p\n" }, gh, async (emit, c) => {
			await emit("tool_result", PUSH, c);
			await emit("agent_end", { messages: [] }, c);
		});
		assert.equal(sent.length, 0);
		assert.deepEqual(c.notes, []);
	}
});

test("PR feedback gate (pi): a malformed prFeedback never costs the verify follow-up (C1)", async () => {
	const gh = prGh(prOpen());
	const { sent } = await prGate({ "AGENTS.md": "## Commands\n- `npm test`\n", ".pi/guard.json": JSON.stringify({ prFeedback: { ignore: { author: "bob" } } }) }, gh, async (emit, c) => {
		await emit("tool_result", { toolName: "edit", input: { path: "a.ts" }, isError: false }, c);
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(sent.length, 1);
	assert.match(sent[0]!.message.content, /Verify gate:/);
	assert.match(sent[0]!.message.content, /PR feedback gate:/);
});

test("PR feedback gate (pi): at most three branches per prompt; the recheck names the branch and, untrusted, skips the config (C6, F5, S4)", async () => {
	const gh = prGh(prOpen());
	const { sent, dir } = await prGate({ "AGENTS.md": "# p\n" }, gh, async (emit, c) => {
		for (const b of ["feat/a", "feat/b", "feat/c", "feat/d"]) await emit("tool_result", pushTo(b), c);
		await emit("agent_end", { messages: [] }, c);
	}, { trusted: false });
	assert.equal(gh.calls(), 6, "the fourth branch isn't kept (three checks, two gh calls each)");
	assert.equal(sent.length, 1);
	assert.ok(sent[0]!.message.content.includes(`--repo "${dir}" --branch "feat/a" --no-config`), sent[0]!.message.content);
});

test("PR feedback gate (pi): a follow-up the user's next prompt replaced doesn't skip that prompt's check (C4)", async () => {
	const gh = prGh(prOpen());
	const { sent } = await prGate({ "AGENTS.md": "# p\n" }, gh, async (emit, c) => {
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
		// The follow-up's turn never ran; the user writes again.
		await emit("input", { text: "again", source: "interactive" }, c);
		await emit("tool_result", pushTo("feat/y"), c);
		writeFileSync(join(gh.dir, "response.json"), JSON.stringify(prOpen()).replace("Does this handle EUR?", "And GBP?").replace(/"I1"/g, '"I2"'));
		await emit("agent_end", { messages: [] }, c);
	});
	assert.equal(sent.length, 2);
});

test("PR feedback gate (pi): a hanging gh is a timed-out note within the budget (C3)", async () => {
	const gh = prGh(prOpen());
	writeFileSync(join(gh.dir, "gh"), `#!/bin/sh\necho call >> "${gh.dir}/calls.txt"\nsleep 9\n`);
	const started = Date.now();
	const { sent, c } = await prGate({ "AGENTS.md": "# p\n" }, gh, async (emit, c) => {
		await emit("tool_result", PUSH, c);
		await emit("agent_end", { messages: [] }, c);
	});
	assert.ok(Date.now() - started < 8000);
	assert.equal(sent.length, 0);
	assert.match(c.notes[0] ?? "", /^PR feedback gate: PR feedback not checked: timed out after/);
});

/** A verify session in a git project where `change` edits `file` as pi's edit tool reports it and `check` passes every command. */
async function keyedSession(files: Record<string, string> = COMMANDS) {
	const { dir } = gitProject(files);
	const { pi, emit, sent } = fakePi();
	verify(pi);
	const c = ctx(dir);
	await emit("session_start", { reason: "startup" }, c);
	const change = async (content: string, file = "src/a.ts") => {
		writeFileSync(join(dir, file), content);
		await emit("tool_result", { toolName: "edit", input: { path: file }, isError: false }, c);
	};
	const check = async () => {
		for (const command of ["npm test", "npm run typecheck"]) await bashCall(emit, c, command);
	};
	const end = async () => {
		await emit("agent_end", { messages: [] }, c);
		return sent.length;
	};
	return { dir, emit, c, change, check, end };
}

test("verify: content restored to what the checks passed on is credited at agent_end", async () => {
	const s = await keyedSession();
	await s.change("export const a = 2;\n");
	await s.check();
	await s.change("export const a = 3;\n");
	await s.change("export const a = 2;\n");
	assert.equal(verifyState.unverified, true);
	assert.equal(await s.end(), 0);
	assert.equal(verifyState.unverified, false);
});

test("verify: a squash merge of the verified tree is credited", async () => {
	const s = await keyedSession();
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, stdio: "pipe" });
	git("checkout", "-q", "-b", "feat");
	await s.change("export const a = 2;\n");
	await bashCall(s.emit, s.c, "git commit -qam a2", false, () => git("commit", "-qam", "a2"));
	await s.check();
	await bashCall(s.emit, s.c, "git checkout main", false, () => git("checkout", "-q", "main"));
	await bashCall(s.emit, s.c, "git merge --squash feat", false, () => git("merge", "-q", "--squash", "feat"));
	await bashCall(s.emit, s.c, "git commit -m squashed", false, () => git("commit", "-q", "-m", "squashed"));
	assert.equal(verifyState.unverified, true, "the checkout counted as edits");
	assert.equal(await s.end(), 0);
});

test("verify: content that differs from the verified one still follows up", async () => {
	for (const differ of [(s: Awaited<ReturnType<typeof keyedSession>>) => s.change("export const a = 4;\n"), (s: Awaited<ReturnType<typeof keyedSession>>) => s.change("export const b = 1;\n", "src/b.ts")]) {
		const s = await keyedSession();
		await s.change("export const a = 2;\n");
		await s.check();
		await differ(s);
		assert.equal(await s.end(), 1);
	}
});

test("verify: a check's own changes leave no content key behind", async () => {
	// The typecheck run changed the code after npm test passed: restoring that content must not count as verified.
	const s = await keyedSession();
	await s.change("export const a = 2;\n");
	await bashCall(s.emit, s.c, "npm test");
	await bashCall(s.emit, s.c, "npm run typecheck", false, () => writeFileSync(join(s.dir, "src/a.ts"), "export const a = 3;\n"));
	await s.change("export const a = 3;\n");
	assert.equal(await s.end(), 1);
});

test("review gate: a review of content the checks already passed on keeps its verdict", async () => {
	const s = await keyedSession({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, encoding: "utf8" }).trim();
	git("switch", "-qc", "feat/a");
	await s.change("export const a = 2;\n");
	git("commit", "-qam", "feat: a");
	await bashCall(s.emit, s.c, "npm test");
	await s.change("export const a = 9;\n");
	await s.change("export const a = 2;\n");
	assert.equal(verifyState.unverified, true);
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const c = ctx(s.dir);
	await g.emit("input", { text: "review", source: "interactive" }, c);
	const verdict = `Reviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${git("rev-parse", "HEAD")}\nReady to merge: Yes`;
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: verdict }] }, isError: false }, c);
	assert.equal(c.notes.some((n) => /Inconclusive/.test(n)), false);
	assert.equal((await g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, c))?.block, undefined);
});

test("verify: a branch verified before its commit, squash-merged and pulled, is credited (user ruling 2026-11-18: the key is of content only)", async () => {
	const s = await keyedSession();
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, stdio: "pipe" });
	git("checkout", "-q", "-b", "feat");
	await s.change("export const a = 2;\n");
	await s.check();
	await bashCall(s.emit, s.c, "git commit -qam a2", false, () => git("commit", "-qam", "a2"));
	await bashCall(s.emit, s.c, "git checkout main", false, () => git("checkout", "-q", "main"));
	await bashCall(s.emit, s.c, "git merge --squash feat", false, () => git("merge", "-q", "--squash", "feat"));
	await bashCall(s.emit, s.c, "git commit -m squashed", false, () => git("commit", "-q", "-m", "squashed"));
	assert.equal(verifyState.unverified, true, "the checkout counted as edits");
	assert.equal(await s.end(), 0);
});

test("verify: an edit the content key can't see drops the key until the next green run", async () => {
	const s = await keyedSession({ ...COMMANDS, ".gitignore": ".env.test\n" });
	await s.change("export const a = 2;\n");
	await s.check();
	await s.change("X=2\n", ".env.test");
	assert.equal(await s.end(), 1, "a gitignored file the checks may read");
});

test("verify: no content credit once git is off for the session", async () => {
	const s = await keyedSession();
	await s.change("export const a = 2;\n");
	await s.check();
	mkdirSync(join(s.dir, "many"));
	for (let i = 0; i <= 5001; i++) writeFileSync(join(s.dir, "many", `f${i}`), "");
	await s.change("export const a = 3;\n");
	rmSync(join(s.dir, "many"), { recursive: true });
	await s.change("export const a = 2;\n");
	assert.equal(await s.end(), 1, "git listed past its limit once, so the key can't be trusted for the session");
});

test("verify: a branch that also changed ignored docs is credited after its squash merge", async () => {
	const s = await keyedSession();
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, stdio: "pipe" });
	git("checkout", "-q", "-b", "feat");
	await s.change("export const a = 2;\n");
	writeFileSync(join(s.dir, "AGENTS.md"), "## Commands\n- `npm test`\n- `npm run typecheck`\n\nNotes for a = 2.\n");
	await s.check();
	await bashCall(s.emit, s.c, "git commit -qam a2", false, () => git("commit", "-qam", "a2"));
	await bashCall(s.emit, s.c, "git checkout main", false, () => git("checkout", "-q", "main"));
	await bashCall(s.emit, s.c, "git merge --squash feat", false, () => git("merge", "-q", "--squash", "feat"));
	await bashCall(s.emit, s.c, "git commit -m squashed", false, () => git("commit", "-q", "-m", "squashed"));
	assert.equal(await s.end(), 0);
});

test("verify: an edit later hidden from git, or made through a symlink, gets the follow-up", async () => {
	const hidden = await keyedSession();
	await hidden.change("export const a = 2;\n");
	await hidden.check();
	// The verified content is committed, so HEAD's blob for the hidden file is the verified one.
	await bashCall(hidden.emit, hidden.c, "git commit -qam a2", false, () => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qam", "a2"], { cwd: hidden.dir }));
	await hidden.change("export const a = 9;\n");
	await bashCall(hidden.emit, hidden.c, "git update-index --assume-unchanged src/a.ts", false, () => execFileSync("git", ["update-index", "--assume-unchanged", "src/a.ts"], { cwd: hidden.dir }));
	assert.equal(await hidden.end(), 1, "assume-unchanged");

	const linked = await keyedSession();
	const outside = temp("kit-outside-");
	writeFileSync(join(outside, "conf.json"), "{}\n");
	symlinkSync(outside, join(linked.dir, "linked"));
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "add", "linked"], { cwd: linked.dir });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "link"], { cwd: linked.dir });
	await linked.change("export const a = 2;\n");
	await linked.check();
	await linked.change("{\"x\": 1}\n", "linked/conf.json");
	assert.equal(await linked.end(), 1, "through a symlinked folder");
});

test("review gate: content credit counts only for a review of a clean HEAD", async () => {
	const s = await keyedSession({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, encoding: "utf8" }).trim();
	git("switch", "-qc", "feat/a");
	await s.change("export const a = 2;\n");
	git("commit", "-qam", "feat: a");
	await bashCall(s.emit, s.c, "npm test");
	await s.change("export const a = 9;\n");
	git("commit", "-qam", "unverified");
	await s.change("export const a = 2;\n");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const c = ctx(s.dir);
	await g.emit("input", { text: "review", source: "interactive" }, c);
	const verdict = `Reviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${git("rev-parse", "HEAD")}\nReady to merge: Yes`;
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: verdict }] }, isError: false }, c);
	assert.equal(c.notes.some((n) => /Inconclusive/.test(n)), true);
	assert.equal(c.notes.some((n) => /other content than the working tree/.test(n)), true, "the notice names the real cause");
	assert.equal((await g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, c))?.block, true);
});

test("verify: a hidden file deleted in the same call gets the follow-up", async () => {
	const s = await keyedSession();
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, stdio: "pipe" });
	await s.change("export const a = 2;\n");
	await s.check();
	await bashCall(s.emit, s.c, "git commit -qam a2", false, () => git("commit", "-qam", "a2"));
	await s.change("export const a = 9;\n");
	await bashCall(s.emit, s.c, "git update-index --skip-worktree src/a.ts && rm src/a.ts", false, () => {
		git("update-index", "--skip-worktree", "src/a.ts");
		rmSync(join(s.dir, "src/a.ts"));
	});
	assert.equal(await s.end(), 1);
});

test("review gate: a file hidden while the reviewer ran isn't credited by content", async () => {
	const s = await keyedSession({ "AGENTS.md": "## Commands\n- `npm test`\n" });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: s.dir, encoding: "utf8" }).trim();
	git("switch", "-qc", "feat/a");
	await s.change("export const a = 2;\n");
	await bashCall(s.emit, s.c, "npm test");
	await bashCall(s.emit, s.c, "git commit -qam a2", false, () => git("commit", "-qam", "a2"));
	await s.change("export const a = 9;\n");
	// Hidden inside the subagent call, so verify's own tracking hasn't seen it yet when the guard reads the result.
	git("update-index", "--assume-unchanged", "src/a.ts");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	const c = ctx(s.dir);
	await g.emit("input", { text: "review", source: "interactive" }, c);
	const verdict = `Reviewed BASE: ${git("rev-parse", "main")}\nReviewed HEAD: ${git("rev-parse", "HEAD")}\nReady to merge: Yes`;
	await g.emit("tool_result", { toolName: "subagent", toolCallId: "c1", input: {}, content: [], details: { results: [{ agent: "reviewer", exitCode: 0, finalOutput: verdict }] }, isError: false }, c);
	assert.equal(verifyState.unverified, true);
	assert.equal((await g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, c))?.block, true);
});

/** A repository on a work branch with one commit and `npm test` as its check, with the guard loaded on its own stores. */
function reviewRepo(commands = ["npm test"]) {
	const dir = project({ "README.md": "x\n", ".pi/verify.json": JSON.stringify({ commands }) });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: mkdtempSync(join(tmpdir(), "guard-reviews-")) });
	verify(g.pi);
	const reviewer = (input: Record<string, unknown>, c = ctx(dir)) => g.emit("tool_call", { toolName: "subagent", toolCallId: `s${Math.random()}`, input }, c);
	const verdict = (sha: string, v: string, base: string) => `Reviewed BASE: ${base}\nReviewed HEAD: ${sha}\nReady to merge: ${v}`;
	const reviewed = async (sha: string, v: string, base: string) => {
		await g.emit("input", { text: "review", source: "interactive" }, ctx(dir));
		await g.emit("tool_result", { toolName: "subagent", toolCallId: `r${Math.random()}`, input: {}, content: [], details: { mode: "single", results: [{ agent: "reviewer", exitCode: 0, finalOutput: verdict(sha, v, base) }] }, isError: false }, ctx(dir));
	};
	const pr = (c = ctx(dir)) => g.emit("tool_call", { toolName: "bash", input: { command: "gh pr create --fill" } }, c);
	return { dir, git, g, reviewer, reviewed, pr };
}

test("review dispatch: a reviewer subagent doesn't start on unverified edits; other agents do", async () => {
	const r = reviewRepo();
	verifyState.unverified = true;
	for (const input of [{ agent: "reviewer", task: "review" }, { tasks: [{ agent: "scout", task: "x" }, { agent: "reviewer", task: "y" }] }, { chain: [{ agent: "reviewer", task: "z" }] }]) {
		const blocked = await r.reviewer(input);
		assert.equal(blocked?.block, true, JSON.stringify(input));
		assert.match(blocked.reason, /`npm test`.*run_verification/);
	}
	assert.equal(await r.reviewer({ agent: "scout", task: "look" }), undefined, "other agents aren't the review");
	verifyState.unverified = false;
	assert.equal(await r.reviewer({ agent: "reviewer", task: "review" }), undefined, "verified: the review starts");
});

test("review dispatch: a third round without a Yes asks the user", async () => {
	const r = reviewRepo();
	const main = r.git("rev-parse", "main");
	const head = r.git("rev-parse", "HEAD");
	await r.reviewed(head, "No", main);
	writeFileSync(join(r.dir, "a.ts"), "export const a = 2;\n");
	r.git("commit", "-qam", "fix");
	await r.reviewed(r.git("rev-parse", "HEAD"), "With fixes", head);
	// As in a session: the checks pass before the next review.
	await r.g.tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(r.dir));
	const declined = ctx(r.dir, { confirm: false });
	assert.equal((await r.reviewer({ agent: "reviewer", task: "review" }, declined))?.block, true);
	assert.match(declined.asked[0]!, /two review rounds without a Yes/);
	assert.equal(await r.reviewer({ agent: "reviewer", task: "review" }, ctx(r.dir, { confirm: true })), undefined, "the user allows another round");
	assert.equal((await r.reviewer({ agent: "reviewer", task: "review" }, ctx(r.dir, { hasUI: false })))?.block, true, "no UI: blocked");
});

test("/waive-review records a waiver for HEAD, which lands that commit only", async () => {
	const r = reviewRepo();
	assert.equal((await r.pr())?.block, true);
	await r.g.commands.get("waive-review").handler("", ctx(r.dir, { hasUI: false }));
	const noWaiver = ctx(r.dir, { confirm: false });
	await r.pr(noWaiver);
	assert.match(noWaiver.asked[0]!, /no reviewer verdict recorded/, "without a UI the command isn't the user's word: nothing waived");
	assert.doesNotMatch(noWaiver.asked[0]!, /waived its review/);
	const c = ctx(r.dir);
	await r.g.commands.get("waive-review").handler("", c);
	const head = r.git("rev-parse", "HEAD").slice(0, 7);
	assert.match(c.notes.join("\n"), new RegExp(`Waived by you for ${head} \\(feat/a\\)`));
	const asked = ctx(r.dir, { confirm: true });
	assert.equal(await r.pr(asked), undefined, "the user confirms the waived commit");
	assert.match(asked.asked[0]!, new RegExp(`${head} has no reviewer Yes: the user waived its review`));
	writeFileSync(join(r.dir, "b.ts"), "export const b = 1;\n");
	r.git("add", "-A");
	r.git("commit", "-qm", "b");
	const next = ctx(r.dir, { confirm: false });
	await r.pr(next);
	assert.match(next.asked[0]!, /no reviewer verdict recorded/, "the next commit isn't waived");
});

test("review gate: a Yes carries to a conflict-free rebase only on verified content", async () => {
	const r = reviewRepo();
	await r.reviewed(r.git("rev-parse", "HEAD"), "Yes", r.git("rev-parse", "main"));
	r.git("switch", "-q", "main");
	writeFileSync(join(r.dir, "other.ts"), "export const other = 1;\n");
	r.git("add", "-A");
	r.git("commit", "-qm", "other");
	r.git("switch", "-q", "feat/a");
	r.git("rebase", "-q", "main");
	await r.g.emit("session_start", {}, ctx(r.dir));
	const asked = ctx(r.dir, { confirm: false });
	assert.equal((await r.pr(asked))?.block, true, "nothing in this session checked the rebased commit");
	assert.match(asked.asked[0]!, /same change as [0-9a-f]{7}, whose Yes carries over once the checks pass on it: run the run_verification tool/);
	assert.doesNotMatch(asked.asked[0]!, /requesting-code-review/);
	const result = await r.g.tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(r.dir));
	assert.equal(result.details.ok, true);
	assert.equal(await r.pr(), undefined, "a passing run of every check proves this content: the Yes carries");
});

test("guard: starting pi or Claude Code with waive-review is blocked", async () => {
	const r = reviewRepo();
	for (const command of ['pi -p "/waive-review"', 'claude -p "/eng-kit:waive-review"']) {
		const blocked = await r.g.emit("tool_call", { toolName: "bash", input: { command } }, ctx(r.dir));
		assert.equal(blocked?.block, true, command);
		assert.match(blocked.reason, /Only the user waives a review/);
	}
});

test("review dispatch: in a folder of repositories the rounds are the reviewer's repository's", async () => {
	const ws = temp("guard-ws-");
	const reviewsRoot = mkdtempSync(join(tmpdir(), "guard-reviews-"));
	const gits: Record<string, (...args: string[]) => string> = {};
	for (const name of ["a", "b"]) {
		const dir = join(ws, name);
		mkdirSync(dir);
		const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		writeFileSync(join(dir, "README.md"), "x\n");
		git("add", "-A");
		git("commit", "-qm", "init");
		git("switch", "-qc", "feat/x");
		writeFileSync(join(dir, "x.ts"), "export const x = 1;\n");
		git("add", "-A");
		git("commit", "-qm", "x");
		gits[name] = git;
	}
	const a = gits.a!;
	const first = a("rev-parse", "HEAD");
	recordVerdict(join(ws, "a"), first, "No", { promptId: "p1", run: "r1" }, reviewsRoot, { base: a("rev-parse", "main") });
	writeFileSync(join(ws, "a", "x.ts"), "export const x = 2;\n");
	a("commit", "-qam", "fix");
	recordVerdict(join(ws, "a"), a("rev-parse", "HEAD"), "No", { promptId: "p2", run: "r1" }, reviewsRoot, { base: first });
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	const dispatch = (input: Record<string, unknown>, c = ctx(ws, { confirm: false })) => g.emit("tool_call", { toolName: "subagent", toolCallId: `s${Math.random()}`, input }, c);
	assert.equal((await dispatch({ agent: "reviewer", task: "review", cwd: "a" }))?.block, true, "a has two rounds");
	assert.equal(await dispatch({ agent: "reviewer", task: "review", cwd: "b" }), undefined, "b's review isn't held by a's rounds");
});

test("review gate: a run of only some checks in a verified state doesn't prove the content for a carry", async () => {
	const r = reviewRepo(["npm test", "npm run lint"]);
	await r.reviewed(r.git("rev-parse", "HEAD"), "Yes", r.git("rev-parse", "main"));
	await r.g.emit("session_start", {}, ctx(r.dir));
	await r.g.tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(r.dir));
	// Every check passed on this content; then the branch is rebased where the session doesn't see it.
	r.git("switch", "-q", "main");
	writeFileSync(join(r.dir, "other.ts"), "export const other = 1;\n");
	r.git("add", "-A");
	r.git("commit", "-qm", "other");
	r.git("switch", "-q", "feat/a");
	r.git("rebase", "-q", "main");
	await r.g.tools.get("run_verification").execute("id", { only: ["npm test"] }, undefined, undefined, ctx(r.dir));
	const asked = ctx(r.dir, { confirm: false });
	await r.pr(asked);
	assert.match(asked.asked[0]!, /run the run_verification tool/, "one of two checks on the rebased content proves nothing");
	await r.g.tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(r.dir));
	assert.equal(await r.pr(), undefined, "every check passed on it: the Yes carries");
});

test("review dispatch: each reviewer step's own cwd decides its rounds", async () => {
	const r = reviewRepo();
	const main = r.git("rev-parse", "main");
	const head = r.git("rev-parse", "HEAD");
	await r.reviewed(head, "No", main);
	writeFileSync(join(r.dir, "a.ts"), "export const a = 2;\n");
	r.git("commit", "-qam", "fix");
	await r.reviewed(r.git("rev-parse", "HEAD"), "With fixes", head);
	await r.g.tools.get("run_verification").execute("id", {}, undefined, undefined, ctx(r.dir));
	const other = temp("guard-other-");
	const declined = ctx(r.dir, { confirm: false });
	const call = { cwd: other, tasks: [{ agent: "scout", task: "x" }, { agent: "reviewer", task: "review", cwd: r.dir }] };
	assert.equal((await r.g.emit("tool_call", { toolName: "subagent", toolCallId: "t1", input: call }, declined))?.block, true);
	assert.match(declined.asked[0]!, /two review rounds without a Yes/, "the step's cwd names the branch with two rounds");
});

test("run_verification runs alone, never beside another call of the same message", () => {
	const { pi, tools } = fakePi();
	verify(pi);
	assert.equal(tools.get("run_verification").executionMode, "sequential");
});

test("guard config: an unknown gate mode is reported and counts as local", async () => {
	const dir = project({ ".pi/guard.json": JSON.stringify({ checks: "x", review: "server" }) });
	const { pi, emit } = fakePi();
	guard(pi);
	const c = ctx(dir);
	await emit("tool_call", { toolName: "read", input: { path: "README.md" } }, c);
	assert.match(c.notes.join("\n"), /"checks" must be one of "local", "ci"; it counts as "local"/);
});

// ---------- Gate modes (0.45.0) ----------

/**
 * A repository with a bare remote, on branch feat/a one commit ahead of main, with the given `.pi` guard and verify
 * configs, and the guard and verify extensions on one fake pi.
 */
async function modeRepo(guardJson: Record<string, unknown>, verifyJson?: Record<string, unknown>, opts: { trusted?: boolean } = {}) {
	const dir = temp("pi-modes-");
	const remote = temp("pi-modes-remote-");
	const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();
	spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	mkdirSync(join(dir, ".pi"));
	writeFileSync(join(dir, ".pi", "guard.json"), JSON.stringify(guardJson));
	if (verifyJson) writeFileSync(join(dir, ".pi", "verify.json"), JSON.stringify(verifyJson));
	writeFileSync(join(dir, "README.md"), "x\n");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("remote", "add", "origin", remote);
	git("push", "-q", "origin", "main");
	git("switch", "-qc", "feat/a");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "feat: a");
	const watchRoot = temp("pi-modes-watch-");
	const reviewsRoot = temp("pi-modes-reviews-");
	const g = fakePi();
	guard(g.pi, { reviewsRoot });
	verify(g.pi, { watchRoot });
	const at = (o: Parameters<typeof ctx>[1] = {}) => ctx(dir, { trusted: opts.trusted, ...o });
	await g.emit("session_start", { reason: "startup" }, at());
	/** A shell call the guard judges: its result, what the user was asked, and the notes shown. */
	const bash = async (command: string, o: Parameters<typeof ctx>[1] = {}) => {
		const c = at({ confirm: false, ...o });
		const result = await g.emit("tool_call", { toolName: "bash", toolCallId: `b${Math.random()}`, input: { command } }, c);
		return { result, asked: c.asked.join("\n"), notes: c.notes.join("\n") };
	};
	const ran = (command: string, during = () => {}) => bashCall(g.emit, at(), command, false, during);
	const edit = async (file: string, content: string) => {
		writeFileSync(join(dir, file), content);
		await g.emit("tool_result", { toolName: "edit", input: { path: file }, isError: false }, at());
	};
	/** agent_end, and the follow-up it sent, if any. */
	const end = async () => {
		const before = g.sent.length;
		await g.emit("agent_end", { messages: [] }, at());
		return g.sent.slice(before).map((s) => String(s.message.content)).join("\n");
	};
	return { dir, git, g, at, bash, ran, edit, end, watchRoot, reviewsRoot };
}
const PUSH_A = "git push -u origin feat/a";

test("checks: ci (pi) — agent_end sends no follow-up for unverified edits; checks: local, or an untrusted project, still does", async () => {
	const ci = await modeRepo({ checks: "ci" }, { commands: ["npm test"] });
	await ci.edit("a.ts", "export const a = 2;\n");
	assert.equal(await ci.end(), "");
	const local = await modeRepo({}, { commands: ["npm test"] });
	await local.edit("a.ts", "export const a = 2;\n");
	assert.match(await local.end(), /Verify gate: files changed/);
	const untrusted = await modeRepo({ checks: "ci" }, { commands: ["npm test"] }, { trusted: false });
	await untrusted.edit("a.ts", "export const a = 2;\n");
	assert.match(await untrusted.end(), /Verify gate: files changed/, "the modes loosen the gates: only a trusted project's count");
});

test("checks: ci (pi) — a push asks for the fast checks on the commit it sends", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm test", "npm run lint"], fast: ["npm run lint"] });
	const asked = await p.bash(PUSH_A);
	assert.equal(asked.result?.block, true);
	assert.match(asked.asked, /Fast checks: [0-9a-f]{7} goes to the remote once the fast checks pass on it: run the run_verification tool with only: \["npm run lint"\], then push again/);
	assert.doesNotMatch(asked.asked, /npm test/);
	assert.equal((await p.bash(PUSH_A, { hasUI: false })).result?.block, true, "no UI: blocked");
	assert.equal((await p.bash(PUSH_A, { confirm: true })).result, undefined, "the user allows it");
	await p.ran("npm run lint");
	assert.equal((await p.bash(PUSH_A)).result, undefined, "the fast checks passed on HEAD's content");
	await p.edit("a.ts", "export const a = 2;\n");
	await p.ran("git commit -qam more", () => p.git("commit", "-qam", "more"));
	assert.equal((await p.bash(PUSH_A)).result?.block, true, "a new commit after the run");
	await p.g.tools.get("run_verification").execute("id", {}, undefined, undefined, p.at());
	assert.equal((await p.bash(PUSH_A)).result, undefined, "a full run counts for the fast tier too");
});

test("checks: ci (pi) — the prompt's PR push needs a PR watcher before the run ends", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm run lint"] });
	// The PR feedback gate reads only repositories whose remote is on GitHub, and a PR whose head is the pushed branch.
	p.git("remote", "set-url", "origin", "git@github.com:o/r.git");
	const response = prOpen() as { data: { repository: { pullRequest: Record<string, unknown> } } };
	// One object for both queries: no open items, so only the watch requirement can follow up.
	Object.assign(response.data.repository.pullRequest, { comments: { totalCount: 0, nodes: [] }, isCrossRepository: false, headRepositoryOwner: { login: "o" }, headRepository: { nameWithOwner: "o/r" }, headRefName: "feat/a" });
	const gh = prGh(response);
	const pushed = () => p.g.emit("tool_result", { toolName: "bash", toolCallId: `p${Math.random()}`, input: { command: PUSH_A }, isError: false }, p.at());
	await withGh(gh, async () => {
		await pushed();
		assert.match(await p.end(), /PR watch: these PRs must be followed until CI report on the head\. .*PR #48 \(head abc123\): the watch_pr tool with repo: "\." and pr: 48/);
		for (const [record, settled] of [
			[{ pr: 48, head: "abc123", event: "ready" as const, pid: 1, at: 1, modes: "ci/local/" }, true],
			[{ pr: 48, head: "old999", event: "ready" as const, pid: 1, at: 1, modes: "ci/local/" }, false],
			[{ pr: 49, head: "abc123", event: "ready" as const, pid: 1, at: 1, modes: "ci/local/" }, false],
			[{ pr: 48, head: "abc123", pid: process.pid, at: Date.now(), modes: "ci/local/" }, true],
			[{ pr: 48, head: "old999", pid: process.pid, at: Date.now(), modes: "ci/local/" }, true],
			[{ pr: 48, head: "abc123", pid: process.pid, at: Date.now() - 10 * 60_000, modes: "ci/local/" }, false],
			[{ pr: 48, head: "abc123", event: "ready" as const, pid: 1, at: 1, modes: "local/local/" }, false],
		] as const) {
			await p.g.emit("input", { text: "go on", source: "interactive" }, p.at());
			await pushed();
			writeWatchRecord(p.dir, record, p.watchRoot);
			assert.equal(/PR watch/.test(await p.end()), !settled, JSON.stringify(record));
		}
	});
});

test("review: server (pi) — a PR needs no Yes; landing on the base still asks", async () => {
	const p = await modeRepo({ review: "server" });
	assert.equal((await p.bash(["gh", "pr", "create", "--fill"].join(" "))).result, undefined);
	const base = await p.bash("git push origin feat/a:main");
	assert.equal(base.result?.block, true);
	assert.match(base.asked, /reviewer/);
});

test("checks: ci (pi) — a reviewer dispatch owes only the fast commands", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm test", "npm run lint"], fast: ["npm run lint"] });
	await p.edit("a.ts", "export const a = 2;\n");
	const reviewer = () => p.g.emit("tool_call", { toolName: "subagent", toolCallId: `s${Math.random()}`, input: { agent: "reviewer", task: "review" } }, p.at());
	const refused = await reviewer();
	assert.equal(refused?.block, true);
	assert.match(refused.reason, /`npm run lint`/);
	assert.doesNotMatch(refused.reason, /`npm test`/);
	await p.ran("npm run lint");
	assert.equal(await reviewer(), undefined, "the fast checks passed: the review starts, and CI runs the rest");
});

test("checks: ci (pi) — in a folder of repositories the folder's mode judges a repository's push", async () => {
	const ws = project({ ".pi/guard.json": JSON.stringify({ checks: "ci" }), ".pi/verify.json": JSON.stringify({ commands: ["npm run lint"] }) });
	const remote = temp("pi-modes-ws-remote-");
	spawnSync("git", ["init", "-q", "--bare", "-b", "main"], { cwd: remote });
	const a = join(ws, "a");
	mkdirSync(join(a, ".pi"), { recursive: true });
	const git = (...args: string[]) => spawnSync("git", args, { cwd: a, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	writeFileSync(join(a, ".pi", "guard.json"), JSON.stringify({ checks: "local" }));
	writeFileSync(join(a, "README.md"), "x\n");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("remote", "add", "origin", remote);
	git("push", "-q", "origin", "main");
	git("switch", "-qc", "feat/x");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: temp("pi-modes-ws-reviews-") });
	verify(g.pi);
	await g.emit("session_start", { reason: "startup" }, ctx(ws));
	const c = ctx(ws, { confirm: false });
	const result = await g.emit("tool_call", { toolName: "bash", toolCallId: "w1", input: { command: "cd a && git push -u origin feat/x" } }, c);
	assert.equal(result?.block, true, "the folder's checks: ci applies to a's push");
	assert.match(c.asked.join("\n"), /Fast checks/);
	// a's pushed commit is the one judged (round 3, T3): the fast run in the folder covers it, a new commit in a doesn't.
	await bashCall(g.emit, ctx(ws), "npm run lint");
	const after = ctx(ws, { confirm: false });
	await g.emit("tool_call", { toolName: "bash", toolCallId: "w2", input: { command: "cd a && git push -u origin feat/x" } }, after);
	assert.doesNotMatch(after.asked.join("\n"), /Fast checks/);
	writeFileSync(join(a, "x.ts"), "export const x = 1;\n");
	git("add", "-A");
	git("commit", "-qm", "x");
	const again = ctx(ws, { confirm: false });
	await g.emit("tool_call", { toolName: "bash", toolCallId: "w3", input: { command: "cd a && git push -u origin feat/x" } }, again);
	assert.match(again.asked.join("\n"), /Fast checks: [0-9a-f]{7} goes to the remote once/);
});

test("checks: ci (pi) with no commands configured — a push passes, and a note says so once", async () => {
	const p = await modeRepo({ checks: "ci" });
	const first = await p.bash(PUSH_A);
	assert.equal(first.result, undefined);
	assert.match(first.notes, /no verification commands/);
	assert.doesNotMatch((await p.bash(PUSH_A)).notes, /no verification commands/, "once");
});

// ---------- Gate modes: review round 1 fixes ----------

test("checks: ci (pi) — the reviewer's Yes after only the fast checks counts (round 1, R1)", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm test", "npm run lint"], fast: ["npm run lint"] });
	await p.edit("a.ts", "export const a = 2;\n");
	await p.ran("git commit -qam a2", () => p.git("commit", "-qam", "a2"));
	await p.ran("npm run lint");
	const head = p.git("rev-parse", "HEAD");
	const base = p.git("rev-parse", "main");
	const c = p.at();
	await p.g.emit("tool_result", { toolName: "subagent", toolCallId: "r1", input: {}, content: [], details: { mode: "single", results: [{ agent: "reviewer", exitCode: 0, finalOutput: `Reviewed BASE: ${base}\nReviewed HEAD: ${head}\nReady to merge: Yes` }] }, isError: false }, c);
	assert.doesNotMatch(c.notes.join("\n"), /unverified/);
	assert.equal(readReviews(p.dir, p.reviewsRoot).find((r) => r.sha === head)?.verdict, "Yes");
});

test("gate modes (pi): config problems are told once per session, the fast list's too", async () => {
	const p = await modeRepo({ checks: "x" }, { commands: ["npm test"], fast: ["npm run lnt"] });
	const first = (await p.bash("git status")).notes;
	assert.match(first, /"checks" must be one of "local", "ci"/);
	assert.match(first, /"fast" names "npm run lnt"/);
	assert.doesNotMatch((await p.bash("git status")).notes, /must be one of|"fast" names/, "once");
});

test("checks: ci (pi) — an unreadable verify.json makes a push ask, naming the error (round 1, R4)", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm test"] });
	writeFileSync(join(p.dir, ".pi", "verify.json"), '{ "commands": ["npm test"], }');
	const pushed = await p.bash(PUSH_A);
	assert.equal(pushed.result?.block, true);
	assert.match(pushed.asked, /can't be read/);
});

test("review: server with checks: local (pi) — a PR push needs every check passed on the commit it sends", async () => {
	const p = await modeRepo({ review: "server" }, { commands: ["npm test", "npm run lint"], fast: ["npm run lint"] });
	const asked = await p.bash(PUSH_A);
	assert.equal(asked.result?.block, true);
	assert.match(asked.asked, /Checks: [0-9a-f]{7} goes to the remote once the checks pass on it/);
	await p.g.tools.get("run_verification").execute("id", {}, undefined, undefined, p.at());
	assert.equal((await p.bash(PUSH_A)).result, undefined);
});

test("checks: ci (pi) — a new PR needs no Yes once the fast checks passed (round 1, R18)", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm run lint"] });
	await p.ran("npm run lint");
	assert.equal((await p.bash(["gh", "pr", "create", "--fill"].join(" "))).result, undefined);
});

test("gate modes (pi) — an untrusted project's modes don't loosen the review gate or add the fast gate (round 1, R11)", async () => {
	const p = await modeRepo({ checks: "ci", review: "server" }, { commands: ["npm run lint"] }, { trusted: false });
	const pr = await p.bash(["gh", "pr", "create", "--fill"].join(" "));
	assert.equal(pr.result?.block, true);
	assert.match(pr.asked, /Review gate/);
	assert.doesNotMatch((await p.bash(PUSH_A)).asked, /Fast checks/);
});

test("checks: local (pi) — a green run keys no fast tier (round 1, R14)", async () => {
	const p = await modeRepo({}, { commands: ["npm run lint"] });
	await p.ran("npm run lint");
	writeFileSync(join(p.dir, ".pi", "guard.json"), JSON.stringify({ checks: "ci" }));
	assert.equal((await p.bash(PUSH_A)).result?.block, true, "the run under checks: local left no fast key");
});

test("checks: ci (pi) — on GitLab, the prompt's MR push needs `glab ci status --live` after it", async () => {
	const ci = 'test:\n  rules:\n    - if: $CI_PIPELINE_SOURCE == "merge_request_event"\n  script:\n    - npm run lint\n';
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm run lint"] });
	writeFileSync(join(p.dir, ".gitlab-ci.yml"), ci);
	p.git("add", "-A");
	p.git("commit", "-qm", "ci");
	p.git("remote", "set-url", "origin", "git@gitlab.example.com:o/r.git");
	const pushed = () => p.g.emit("tool_result", { toolName: "bash", toolCallId: `p${Math.random()}`, input: { command: PUSH_A }, isError: false }, p.at());
	const watched = () => p.g.emit("tool_result", { toolName: "bash", toolCallId: `w${Math.random()}`, input: { command: "glab ci status --live" }, isError: false }, p.at());
	await pushed();
	assert.match(await p.end(), /MR watch: .*glab ci status --live/);
	await p.g.emit("input", { text: "go on", source: "interactive" }, p.at());
	await pushed();
	await watched();
	assert.doesNotMatch(await p.end(), /MR watch/);
	await p.g.emit("input", { text: "again", source: "interactive" }, p.at());
	await watched();
	await pushed();
	assert.match(await p.end(), /MR watch/, "a watch before the push doesn't follow it");
});

test("checks: ci with prFeedback off (pi) — PR facts it can't collect are a notice (round 1, R15)", async () => {
	const p = await modeRepo({ checks: "ci", prFeedback: { enabled: false } }, { commands: ["npm run lint"] });
	p.git("remote", "set-url", "origin", "git@github.com:o/r.git");
	const gh = prGh({}, { code: 1, stderr: "gh: not logged in" });
	const c = p.at();
	await withGh(gh, async () => {
		await p.g.emit("tool_result", { toolName: "bash", toolCallId: "p1", input: { command: PUSH_A }, isError: false }, c);
		await p.g.emit("agent_end", { messages: [] }, c);
	});
	assert.match(c.notes.join("\n"), /PR watch not checked/);
});

// ---------- Gate modes: review round 2 fixes ----------

test("checks: ci (pi) with no commands — a chained push isn't held by the fast gate (round 2, Q12)", async () => {
	const p = await modeRepo({ checks: "ci" });
	assert.doesNotMatch((await p.bash("git commit -qam x && git push")).asked, /Fast checks/);
});

test("checks: ci (pi) — a landing on the base needs every check on the commit, even with a Yes (round 2 decision)", async () => {
	const p = await modeRepo({ checks: "ci" }, { commands: ["npm test", "npm run lint"], fast: ["npm run lint"] });
	recordVerdict(p.dir, p.git("rev-parse", "HEAD"), "Yes", { promptId: "p1", run: "r1" }, p.reviewsRoot, { base: p.git("rev-parse", "main") });
	await p.ran("npm run lint");
	assert.match((await p.bash("git push origin feat/a:main")).asked, /lands on the base once the checks pass on it/);
	await p.g.tools.get("run_verification").execute("id", {}, undefined, undefined, p.at());
	assert.doesNotMatch((await p.bash("git push origin feat/a:main")).asked, /lands on the base once/);
});

test("checks: ci (pi) — a verify.json with a fast list keys the fast tier in any mode (round 2, Q8)", async () => {
	const p = await modeRepo({}, { commands: ["npm test", "npm run lint"], fast: ["npm run lint"] });
	await p.ran("npm run lint");
	writeFileSync(join(p.dir, ".pi", "guard.json"), JSON.stringify({ checks: "ci" }));
	assert.doesNotMatch((await p.bash(PUSH_A)).asked, /Fast checks/, "a guard judging by ci finds the key");
});

test("gate modes (pi) — in a folder of repositories the watch names the repository, and its record with the session's modes settles it (round 2, Q6)", async () => {
	const ws = project({ ".pi/guard.json": JSON.stringify({ checks: "ci" }), ".pi/verify.json": JSON.stringify({ commands: ["npm run lint"] }) });
	const a = join(ws, "a");
	mkdirSync(a);
	const git = (...args: string[]) => spawnSync("git", args, { cwd: a, encoding: "utf8" }).stdout.trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	writeFileSync(join(a, "README.md"), "x\n");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("switch", "-qc", "feat/x");
	git("remote", "add", "origin", "git@github.com:o/r.git");
	const watchRoot = temp("pi-ws-watch-");
	const g = fakePi();
	guard(g.pi, { reviewsRoot: temp("pi-ws-reviews-") });
	verify(g.pi, { watchRoot });
	const c = () => ctx(ws);
	await g.emit("session_start", { reason: "startup" }, c());
	const response = prOpen() as { data: { repository: { pullRequest: Record<string, unknown> } } };
	Object.assign(response.data.repository.pullRequest, { comments: { totalCount: 0, nodes: [] }, isCrossRepository: false, headRepositoryOwner: { login: "o" }, headRepository: { nameWithOwner: "o/r" }, headRefName: "feat/x" });
	const end = async () => {
		const before = g.sent.length;
		await g.emit("agent_end", { messages: [] }, c());
		return g.sent.slice(before).map((s) => String(s.message.content)).join("\n");
	};
	const push = () => g.emit("tool_result", { toolName: "bash", toolCallId: `p${Math.random()}`, input: { command: "cd a && git push -u origin feat/x" }, isError: false }, c());
	await withGh(prGh(response), async () => {
		await push();
		assert.match(await end(), /the watch_pr tool with repo: "a" and pr: 48/);
		await g.emit("input", { text: "go on", source: "interactive" }, c());
		await push();
		writeWatchRecord(a, { pr: 48, head: "abc123", event: "ready", pid: 1, at: 1, modes: "ci/local/" }, watchRoot);
		assert.doesNotMatch(await end(), /PR watch/, "a's record settles it");
	});
});
