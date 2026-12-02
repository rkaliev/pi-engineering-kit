import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DEFAULT_IGNORE } from "../extensions/lib/commands.ts";
import { detectVerifyCommands, HYGIENE_TARGET, planInit } from "../extensions/lib/init.ts";

function project(files: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "init-"));
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(resolve(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), content);
	}
	return dir;
}

const scripts = (s: Record<string, string>) => JSON.stringify({ scripts: s });
const targets = (dir: string) => Object.fromEntries(planInit(dir).map((i) => [i.target, i]));

test("verify commands come from AGENTS.md first", () => {
	const dir = project({ "AGENTS.md": "## Commands\n- `make check`\n", "package.json": scripts({ test: "vitest run" }) });
	assert.deepEqual(detectVerifyCommands(dir), ["make check"]);
});

test("then from package.json scripts, with the package manager from the lockfile", () => {
	const s = scripts({ dev: "vite", test: "vitest run", typecheck: "tsc", lint: "eslint .", build: "vite build", start: "node ." });
	assert.deepEqual(detectVerifyCommands(project({ "package.json": s, "package-lock.json": "{}" })), [
		"npm run typecheck",
		"npm run lint",
		"npm test",
		"npm run build",
	]);
	assert.deepEqual(detectVerifyCommands(project({ "package.json": s, "pnpm-lock.yaml": "" }))[0], "pnpm run typecheck");
	assert.deepEqual(detectVerifyCommands(project({ "package.json": scripts({ test: "jest" }), "yarn.lock": "" })), ["yarn test"]);
	assert.deepEqual(detectVerifyCommands(project({ "package.json": scripts({ test: 'echo "Error: no test specified" && exit 1' }) })), [], "npm's placeholder test script is not a check");
});

test("then from well-known build tools", () => {
	assert.deepEqual(detectVerifyCommands(project({ gradlew: "", "build.gradle.kts": "" })), ["./gradlew check"]);
	assert.deepEqual(detectVerifyCommands(project({ "Cargo.toml": "" })), ["cargo test"]);
	assert.deepEqual(detectVerifyCommands(project({ "go.mod": "" })), ["go vet ./...", "go test ./..."]);
	assert.deepEqual(detectVerifyCommands(project({ "App.sln": "" })), ["dotnet test"]);
	assert.deepEqual(detectVerifyCommands(project({ "pyproject.toml": "" })), ["pytest"]);
	assert.deepEqual(detectVerifyCommands(project({})), []);
});

test("planInit creates what is missing and never plans to overwrite", () => {
	const dir = project({ "package.json": scripts({ test: "vitest run" }), ".pi/guard.json": "{}" });
	const plan = planInit(dir);
	const byTarget = Object.fromEntries(plan.map((i) => [i.target, i]));

	assert.equal(byTarget[".pi/guard.json"]!.status, "exists");
	assert.equal(byTarget[".pi/verify.json"]!.status, "create");
	assert.deepEqual(JSON.parse(byTarget[".pi/verify.json"]!.content!), { commands: ["npm test"], timeoutSec: 600, ignore: DEFAULT_IGNORE });
	assert.equal(byTarget[".pi/model-routing.json"]!.status, "create");
	assert.ok(JSON.parse(byTarget[".pi/model-routing.json"]!.content!).modes.deep);
	assert.equal(byTarget[".pi/settings.json"]!.status, "create");
	assert.deepEqual(JSON.parse(byTarget[".pi/settings.json"]!.content!), { packages: ["npm:pi-subagents"] });
	assert.equal(byTarget["AGENTS.md"]!.status, "missing", "AGENTS.md is left to /onboard");
	for (const item of plan) assert.ok(item.content === undefined || item.content.endsWith("\n"));
});

test("planInit merges pi-subagents into existing settings without touching other keys", () => {
	const existing = { packages: ["git:example.com/kit@v1"], defaultThinkingLevel: "high" };
	const dir = project({ ".pi/settings.json": JSON.stringify(existing), "AGENTS.md": "# x\n" });
	const settings = planInit(dir).find((i) => i.target === ".pi/settings.json")!;
	assert.equal(settings.status, "merge");
	assert.deepEqual(JSON.parse(settings.content!), { ...existing, packages: [...existing.packages, "npm:pi-subagents"] });
	assert.equal(planInit(dir).find((i) => i.target === "AGENTS.md")!.status, "exists");

	const done = project({ ".pi/settings.json": JSON.stringify({ packages: [{ source: "npm:pi-subagents" }] }) });
	assert.equal(planInit(done).find((i) => i.target === ".pi/settings.json")!.status, "exists");

	const broken = project({ ".pi/settings.json": "{ not json" });
	assert.equal(planInit(broken).find((i) => i.target === ".pi/settings.json")!.status, "exists", "broken JSON is left alone");
});

test("verify.json without detectable commands is still created, empty, with a hint", () => {
	const item = planInit(project({})).find((i) => i.target === ".pi/verify.json")!;
	assert.deepEqual(JSON.parse(item.content!).commands, []);
	assert.match(item.why, /fill in/i);
});

test("kit-init reports whether CI runs every verification command", async () => {
	const { ciCoverage } = await import("../extensions/lib/ci.ts");
	const verify = JSON.stringify({ commands: ["npm test", "npm run typecheck"] });
	const none = project({ ".pi/verify.json": verify });
	const ciOf = (dir: string) => planInit(dir).find((i) => i.target === "CI")!;
	assert.equal(ciOf(none).status, "missing");
	assert.match(ciOf(none).why, /no CI configuration/);

	const stale = project({ ".pi/verify.json": verify, ".github/workflows/ci.yml": "jobs:\n  t:\n    steps:\n      - run: npm   test\n" });
	assert.equal(ciOf(stale).status, "missing");
	assert.match(ciOf(stale).why, /doesn't run: npm run typecheck/);
	assert.deepEqual(ciCoverage(stale, ["npm test"]).missing, [], "whitespace is normalized");

	const noDocsCheck = project({ ".pi/verify.json": verify, ".gitlab-ci.yml": "test:\n  script:\n    - npm run typecheck\n    - npm test\n" });
	assert.equal(ciOf(noDocsCheck).status, "missing");
	assert.match(ciOf(noDocsCheck).why, /working-docs check/);
	assert.doesNotMatch(ciOf(noDocsCheck).why, /doesn't run/);

	const gitlab = "test:\n  script:\n    - npm run typecheck\n    - npm test\nworking-docs:\n  script:\n    - true\n";
	const ok = project({ ".pi/verify.json": verify, ".gitlab-ci.yml": gitlab });
	assert.equal(ciOf(ok).status, "exists");
	assert.match(ciOf(ok).why, /\.gitlab-ci\.yml runs every verification command and the working-docs check/);

	const optedOut = project({ ".pi/verify.json": verify, ".pi/guard.json": JSON.stringify({ workDocs: [] }), ".gitlab-ci.yml": "test:\n  script:\n    - npm run typecheck\n    - npm test\n" });
	assert.equal(ciOf(optedOut).status, "exists", "workDocs: [] turns the check off");
});

test("test-hygiene: offered without the flag, the package's own script with it, and an older copy is reported", () => {
	const script = readFileSync(resolve(import.meta.dirname, "..", "scripts", "test-hygiene.ts"), "utf8");
	const item = (dir: string, copy = false) => planInit(dir, { copyHygiene: copy }).find((i) => i.target === HYGIENE_TARGET)!;
	const fresh = project({ "package.json": "{}" });
	assert.equal(item(fresh).status, "missing", "never written without the user's agreement");
	assert.match(item(fresh).why, /\/kit-init --test-hygiene/);
	assert.deepEqual([item(fresh, true).status, item(fresh, true).content], ["create", script]);
	assert.equal(item(project({ [HYGIENE_TARGET]: script })).status, "exists");
	const olderDir = project({ [HYGIENE_TARGET]: 'export const VERSION = "0";\n' });
	assert.match(item(olderDir).why, /v0 is older/);
	assert.equal(item(olderDir, true).status, "merge", "--test-hygiene replaces an older copy");
	assert.equal(item(project({ [HYGIENE_TARGET]: 'export const VERSION = "999";\n' })).status, "exists", "a newer copy is not called older");
});

test("then from turbo.json tasks, as one turbo run", () => {
	const turbo = JSON.stringify({ tasks: { build: {}, lint: {}, test: {}, typecheck: {} } });
	const s = scripts({ test: "turbo run test" });
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": turbo, "pnpm-workspace.yaml": "", "package.json": s })), ["pnpm turbo run typecheck lint test"]);
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": turbo, "package-lock.json": "{}", "package.json": s })), ["npx --no turbo run typecheck lint test"]);
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": JSON.stringify({ pipeline: { test: {} } }), "yarn.lock": "", "package.json": s })), ["yarn turbo run test"]);
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": "{", "package.json": scripts({ test: "vitest run" }) })), ["npm test"]);
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": JSON.stringify({ tasks: { build: {} } }), "package.json": scripts({ test: "vitest run" }) })), ["npm test"]);
});

const turboTasks = (t: Record<string, unknown>) => JSON.stringify({ tasks: t });

test("turbo with bun runs through bunx --no-install", () => {
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": turboTasks({ test: {} }), "bun.lock": "" })), ["bunx --no-install turbo run test"]);
});

test("turbo task names with a dash are kept", () => {
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": turboTasks({ "type-check": {}, test: {} }), "package-lock.json": "{}" })), ["npx --no turbo run type-check test"]);
});

test("a documented verify command wins over turbo.json", () => {
	assert.deepEqual(detectVerifyCommands(project({ "CLAUDE.md": "## Commands\n- `make check`\n", "turbo.json": turboTasks({ test: {} }) })), ["make check"]);
});

test("pnpm-workspace.yaml alone selects pnpm; without turbo.json the scripts apply", () => {
	assert.deepEqual(detectVerifyCommands(project({ "pnpm-workspace.yaml": "", "package.json": scripts({ test: "vitest run" }) })), ["pnpm test"]);
});

test("turbo.json and turbo.jsonc may carry comments", () => {
	const commented = '{\n// a comment\n"url": "http://x", /* block */ "tasks": {"lint": {}}\n}';
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": commented, "package-lock.json": "{}" })), ["npx --no turbo run lint"]);
	assert.deepEqual(detectVerifyCommands(project({ "turbo.jsonc": commented, "package-lock.json": "{}" })), ["npx --no turbo run lint"]);
});

test("package-scoped turbo task keys count by their task name", () => {
	assert.deepEqual(detectVerifyCommands(project({ "turbo.json": turboTasks({ "web#test": {}, "//#lint": {} }), "package-lock.json": "{}" })), ["npx --no turbo run lint test"]);
});

test("CI coverage ignores the no-download flags kit-init adds to npx and bunx", async () => {
	const { ciCoverage } = await import("../extensions/lib/ci.ts");
	const ci = (run: string) => project({ ".github/workflows/ci.yml": `jobs:\n  t:\n    steps:\n      - run: ${run}\n` });
	assert.deepEqual(ciCoverage(ci("npx turbo run typecheck lint test"), ["npx --no turbo run typecheck lint test"]).missing, []);
	assert.deepEqual(ciCoverage(ci("npx --no turbo run test"), ["npx turbo run test"]).missing, []);
	assert.deepEqual(ciCoverage(ci("bunx turbo run test"), ["bunx --no-install turbo run test"]).missing, []);
	assert.deepEqual(ciCoverage(ci("npx turbo run lint"), ["npx --no turbo run test"]).missing, ["npx --no turbo run test"]);
	assert.deepEqual(ciCoverage(ci("npx eslint ."), ["npx --no eslint ."]).missing, [], "the flag is normalised for any tool, not only turbo");
});

test("CI coverage treats a turbo run as covering the verify tasks it includes (followups 0.17, criterion 2)", async () => {
	const { ciCoverage } = await import("../extensions/lib/ci.ts");
	const ci = (run: string) =>
		project({ ".github/workflows/ci.yml": `jobs:\n  t:\n    steps:\n      - run: |\n${run.split("\n").map((l) => `          ${l}`).join("\n")}\n` });
	const verify = "pnpm turbo run typecheck lint test";
	const cases: Array<[string, string, string[], boolean]> = [
		// [name, CI run block, verify commands, covered]
		["same tasks, different order", "pnpm turbo run test lint typecheck", [verify], true],
		["extra build task", "pnpm turbo run build typecheck lint test", [verify], true],
		["--affected", "pnpm turbo run typecheck lint test --affected", [verify], true],
		["--cache-dir with value and --continue", "pnpm turbo run typecheck lint test --cache-dir=.turbo --continue --summarize", [verify], true],
		["pnpm exec turbo", "pnpm exec turbo run typecheck lint test", [verify], true],
		["bare turbo run in CI", "turbo run typecheck lint test", [verify], true],
		["after && in a longer line", "pnpm install && pnpm turbo run typecheck lint test", [verify], true],
		["on its own line after other commands", "pnpm install\npnpm turbo run typecheck lint test", [verify], true],
		["--concurrency with a separate value", "pnpm turbo run typecheck lint test --concurrency 4", [verify], true],
		["--no-daemon, --token and --team with values, --env-mode, --cache, --force", "pnpm turbo run typecheck lint test --no-daemon --token ${{ secrets.TURBO_TOKEN }} --team ${{ vars.TURBO_TEAM }} --env-mode=loose --cache=local:rw --force", [verify], true],
		["--token= and --team= with expressions", "pnpm turbo run typecheck lint test --token=${{ secrets.TURBO_TOKEN }} --team=${{ vars.TURBO_TEAM }}", [verify], true],
		["quoted CI command", "\"pnpm turbo run typecheck lint test\"", [verify], true],
		["single-quoted CI command", "'pnpm turbo run typecheck lint test'", [verify], true],
		["verify command with && is matched as text", "pnpm turbo run test", ["pnpm lint && pnpm turbo run test"], false],
		["verify command with && present as text", "pnpm lint && pnpm turbo run test", ["pnpm lint && pnpm turbo run test"], true],
		["verify command with a pipe is matched as text", "pnpm turbo run test", ["pnpm turbo run test | tee out"], false],
		["--filter does not cover", "pnpm turbo run typecheck lint test --filter=web", [verify], false],
		["-F does not cover", "pnpm turbo run typecheck lint test -F web", [verify], false],
		["--dry-run does not cover", "pnpm turbo run typecheck lint test --dry-run", [verify], false],
		["a missing task does not cover", "pnpm turbo run typecheck lint", [verify], false],
		["tasks split over two commands do not cover", "pnpm turbo run typecheck lint\npnpm turbo run test", [verify], false],
		["non-turbo command: text match still covers", "make check", ["make check"], true],
		["non-turbo command: other text does not", "make lint", ["make check"], false],
	];
	for (const [name, run, commands, covered] of cases) {
		assert.deepEqual(ciCoverage(ci(run), commands).missing, covered ? [] : commands, name);
	}
});

test("prTriggered finds CI that runs on pull or merge requests", async () => {
	const { prTriggered } = await import("../extensions/lib/ci.ts");
	const wf = (on: string) => project({ ".github/workflows/ci.yml": `name: ci\n${on}\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n` });
	for (const on of ["on: pull_request", "on: [push, pull_request]", "on: pull_request_target", '"on":\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]', "on:\n  - push\n  - pull_request"]) {
		assert.deepEqual(prTriggered(wf(on)), [".github/workflows/ci.yml"], on);
	}
	assert.deepEqual(prTriggered(wf("on:\n  push:\n    branches: [main]\n# pull_request: later")), [], "only push");
	assert.deepEqual(prTriggered(wf("on: push")), []);
	const gitlab = 'test:\n  rules:\n    - if: $CI_PIPELINE_SOURCE == "merge_request_event"\n  script:\n    - npm test\n';
	assert.deepEqual(prTriggered(project({ ".gitlab-ci.yml": gitlab })), [".gitlab-ci.yml"]);
	assert.deepEqual(prTriggered(project({ ".gitlab-ci.yml": "test:\n  script:\n    - npm test\n" })), []);
});

test("kit-init proposes checks: ci and a fast list when CI runs on pull requests", () => {
	const ci = ".github/workflows/ci.yml";
	const workflow = "on: [push, pull_request]\njobs:\n  t:\n    steps:\n      - run: npm test\n";
	const pkg = scripts({ test: "vitest run", lint: "eslint .", typecheck: "tsc" });
	const plan = targets(project({ "package.json": pkg, [ci]: workflow }));
	const guard = JSON.parse(plan[".pi/guard.json"]!.content!);
	assert.equal(guard.checks, "ci");
	assert.equal(guard.review, undefined, "never review: server");
	assert.match(plan[".pi/guard.json"]!.why, /"review": "server"/, "says how to enable the server review");
	assert.deepEqual(JSON.parse(plan[".pi/verify.json"]!.content!).fast, ["npm run typecheck", "npm run lint"]);
	const none = targets(project({ "package.json": pkg, [ci]: "on: push\njobs: {}\n" }));
	assert.equal(JSON.parse(none[".pi/guard.json"]!.content!).checks, undefined, "no CI on pull requests: no mode");
	assert.equal(JSON.parse(none[".pi/verify.json"]!.content!).fast, undefined);
	const chosen = targets(project({ "package.json": pkg, [ci]: workflow, ".pi/guard.json": JSON.stringify({ checks: "local" }) }));
	assert.equal(chosen[".pi/guard.json"]!.status, "exists");
	assert.doesNotMatch(chosen[".pi/guard.json"]!.why, /checks/, "a project that chose a mode is left as is");
	const unset = targets(project({ "package.json": pkg, [ci]: workflow, ".pi/guard.json": "{}", ".pi/verify.json": JSON.stringify({ commands: ["npm run lint", "npm test"] }) }));
	assert.equal(unset[".pi/guard.json"]!.status, "exists", "an existing file is never rewritten");
	assert.match(unset[".pi/guard.json"]!.why, /add "checks": "ci"/, "it names the key to add");
	assert.equal(unset[".pi/verify.json"]!.status, "exists");
	assert.match(unset[".pi/verify.json"]!.why, /add "fast": \["npm run lint"\]/);
});
