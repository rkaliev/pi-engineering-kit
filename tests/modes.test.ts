import assert from "node:assert/strict";
import test from "node:test";
import { fastCandidates, resolveFast, resolveModes } from "../extensions/lib/modes.ts";

test("resolveModes: both modes default to local", () => {
	assert.deepEqual(resolveModes({}), { checks: "local", review: "local", problems: [] });
});

test("resolveModes keeps known values and a check name", () => {
	assert.deepEqual(resolveModes({ checks: "ci", review: "server", reviewCheck: "AI review" }), { checks: "ci", review: "server", reviewCheck: "AI review", problems: [] });
});

test("resolveModes: an unknown value counts as local, with one problem naming the key", () => {
	const checks = resolveModes({ checks: "CI" });
	assert.equal(checks.checks, "local");
	assert.equal(checks.problems.length, 1);
	assert.match(checks.problems[0]!, /checks/);
	const review = resolveModes({ review: true });
	assert.equal(review.review, "local");
	assert.equal(review.problems.length, 1);
	assert.match(review.problems[0]!, /review/);
	for (const reviewCheck of ["", 3, ["x"]]) {
		const r = resolveModes({ review: "server", reviewCheck });
		assert.equal(r.reviewCheck, undefined, JSON.stringify(reviewCheck));
		assert.equal(r.problems.length, 1);
		assert.match(r.problems[0]!, /reviewCheck/);
	}
});

test("resolveFast: a subset of the commands; missing means every command", () => {
	const commands = ["npm test", "npm run lint"];
	assert.deepEqual(resolveFast(commands, ["npm run lint"]), { fast: ["npm run lint"], problems: [] });
	assert.deepEqual(resolveFast(commands, undefined), { fast: commands, problems: [] });
});

test("resolveFast: a list naming an unknown command, or not a list of commands, means every command, reported", () => {
	const commands = ["npm test", "npm run lint"];
	const unknown = resolveFast(commands, ["npm run x"]);
	assert.deepEqual(unknown.fast, commands);
	assert.equal(unknown.problems.length, 1);
	assert.match(unknown.problems[0]!, /npm run x/);
	for (const raw of [[], "npm test", [1]]) {
		const bad = resolveFast(commands, raw);
		assert.deepEqual(bad.fast, commands, JSON.stringify(raw));
		assert.equal(bad.problems.length, 1, JSON.stringify(raw));
	}
});

test("fastCandidates: linters, type checkers and formatters, not tests", () => {
	assert.deepEqual(
		fastCandidates(["npm test", "npm run lint", "pnpm typecheck", "npx tsc --noEmit", "npm run format:check", "cargo clippy", "ruff check .", "mypy src", "npm run type-check", "npm run build"]),
		["npm run lint", "pnpm typecheck", "npx tsc --noEmit", "npm run format:check", "cargo clippy", "ruff check .", "mypy src", "npm run type-check"],
	);
});
