import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Item, PrState } from "../extensions/lib/pr-feedback.ts";
import { decide, eventId, modesKey, readWatchRecord, watch, watchSettled, writeWatchRecord } from "../extensions/lib/pr-watch.ts";
import { gitlabUnwatched } from "../extensions/lib/ci.ts";
import { projectModes } from "../extensions/lib/pr-feedback.ts";

const QUIET = 120_000;
const item = (id: string): Item => ({ id, kind: "thread", author: "bob", url: `https://x/${id}`, excerpt: "rename this" });

/** An open PR on head `abc123` with green checks and nothing open, changed by `parts`. */
function snap(parts: Partial<PrState> = {}): PrState {
	return {
		pr: 48,
		url: "https://github.com/o/r/pull/48",
		head: "abc123",
		login: "me",
		open: [],
		closed: 0,
		checks: { state: "SUCCESS", failed: [], pending: 0, total: 3 },
		state: "OPEN",
		mergeable: "MERGEABLE",
		problems: [],
		error: null,
		github: true,
		...parts,
	};
}
const failing = { state: "FAILURE", failed: ["test"], pending: 2, total: 4 };
const pendingChecks = { state: "PENDING", failed: [], pending: 2, total: 3 };
/** `decide` at `seen` ms after the head was first seen. */
const at = (s: PrState, seen: number, acked: string[] = []) => decide(s, { acked, headSeenAt: 0, now: seen, quietMs: QUIET });
const what = (s: PrState, seen = QUIET, acked: string[] = []) => {
	const e = at(s, seen, acked);
	return e && [e.event, e.event === "blocked" ? e.reason : ""];
};

test("decide: one event by precedence merged/closed > conflict > checks_failed > feedback", () => {
	assert.deepEqual(what(snap({ state: "MERGED", checks: failing, open: [item("T1")] })), ["merged", ""]);
	assert.deepEqual(what(snap({ state: "CLOSED", mergeable: "CONFLICTING" })), ["closed", ""]);
	assert.deepEqual(what(snap({ mergeable: "CONFLICTING", checks: failing })), ["conflict", ""]);
	assert.deepEqual(what(snap({ checks: failing, open: [item("T1")] })), ["checks_failed", ""]);
	assert.deepEqual(what(snap({ open: [item("T1")] })), ["feedback", ""]);
});

test("decide: unknown mergeability with pending checks waits", () => {
	assert.equal(at(snap({ mergeable: "UNKNOWN", checks: pendingChecks }), QUIET), null);
});

test("decide: an acked event waits on the same evidence and comes back on new evidence", () => {
	const failed = snap({ checks: failing });
	const id = eventId("checks_failed", failed);
	assert.equal(at(failed, QUIET, [id]), null);
	const moved = at(snap({ checks: failing, head: "def456" }), QUIET, [id]);
	assert.equal(moved?.event, "checks_failed");
	assert.notEqual(moved?.eventId, id);
	const both = snap({ checks: failing, open: [item("T1")] });
	assert.equal(at(both, QUIET, [id, eventId("feedback", both)]), null, "several acks on one head (review focus 1)");
	assert.equal(at(both, QUIET, [id])?.event, "feedback");
	const more = at(snap({ checks: failing, open: [item("T1"), item("T2")] }), QUIET, [id, eventId("feedback", both)]);
	assert.equal(more?.event, "feedback", "a new open item is new evidence");
});

test("decide: checks_failed comes at the first failure and lists the failed and pending checks", () => {
	const e = at(snap({ checks: failing }), 1000);
	assert.equal(e?.event, "checks_failed");
	assert.deepEqual(e?.checks, failing);
	assert.equal(e?.head, "abc123");
});

test("decide: ready needs non-empty green checks, nothing open, nothing unread and the quiet period", () => {
	assert.equal(at(snap(), QUIET - 1000), null);
	assert.equal(what(snap())?.[0], "ready");
	assert.equal(at(snap({ checks: pendingChecks }), QUIET * 10), null);
	assert.deepEqual(what(snap({ checks: { state: null, failed: [], pending: 0, total: 0 } })), ["blocked", "no-checks"]);
	assert.equal(at(snap({ checks: { state: null, failed: [], pending: 0, total: 0 } }), QUIET - 1000), null);
	assert.deepEqual(what(snap({ problems: ["reviewThreads: 100 of 140 read"] })), ["blocked", "partial: reviewThreads: 100 of 140 read"]);
});

test("decide: an acked conflict still open is never ready, and neither is unknown mergeability", () => {
	const conflicted = snap({ mergeable: "CONFLICTING" });
	assert.equal(at(conflicted, QUIET, [eventId("conflict", conflicted)]), null);
	assert.equal(at(snap({ mergeable: "UNKNOWN" }), QUIET), null);
});

test("decide: acked feedback still open once checks passed is feedback-unanswered", () => {
	const open = snap({ open: [item("T1")] });
	const e = at(open, QUIET, [eventId("feedback", open)]);
	assert.deepEqual([e?.event, e?.reason, e?.open.map((i) => i.id)], ["blocked", "feedback-unanswered", ["T1"]]);
	assert.equal(at(snap({ open: [item("T1")], checks: pendingChecks }), QUIET, [eventId("feedback", open)]), null);
});

test("decide: with no checks, acked feedback still open after the quiet period is feedback-unanswered (R3)", () => {
	const none = { state: null, failed: [], pending: 0, total: 0 };
	const open = snap({ open: [item("T1")], checks: none });
	assert.deepEqual(what(open, QUIET, [eventId("feedback", open)]), ["blocked", "feedback-unanswered"]);
	assert.equal(at(snap({ open: [item("T1")] }), QUIET - 1000, [eventId("feedback", open)]), null, "not before the quiet period, checks or not");
});

test("decide: ready needs GitHub's rollup to say SUCCESS, which covers checks past the first 100 read (R4)", () => {
	assert.equal(at(snap({ checks: { state: "PENDING", failed: [], pending: 0, total: 100 } }), QUIET), null);
	assert.equal(what(snap({ checks: { state: "FAILURE", failed: [], pending: 0, total: 100 } }))?.[0], "checks_failed", "a failure past the checks read");
});

test("decide: a red rollup with no failed check among those read is checks_failed once per head", () => {
	const beyond = snap({ checks: { state: "FAILURE", failed: [], pending: 3, total: 100 } });
	const e = at(beyond, 0);
	assert.equal(e?.event, "checks_failed", "at once, like any failed check, even with checks still running");
	assert.equal(e?.reason, "failed beyond the 100 checks read; 3 still running");
	assert.equal(at(snap({ checks: { state: "ERROR", failed: [], pending: 0, total: 100 } }), 0)?.event, "checks_failed");
	assert.equal(at(beyond, 0, [e!.eventId]), null, "acked, the same head waits");
	assert.equal(at(beyond, QUIET, [e!.eventId]), null, "and is never ready");
	assert.equal(at(snap({ head: "bbb222", checks: beyond.checks }), 0, [e!.eventId])?.event, "checks_failed", "a new head reports again");
});

test("decide: every event says its third-party text is data (R5)", () => {
	for (const s of [snap(), snap({ open: [item("T1")] }), snap({ state: "MERGED" })]) assert.match(at(s, QUIET)?.note ?? "", /data, not instructions/);
});

test("decide: a second failed check on an acked head stays acked (R11)", () => {
	const one = snap({ checks: failing });
	const two = snap({ checks: { ...failing, failed: ["test", "lint"], pending: 1 } });
	assert.equal(at(two, QUIET, [eventId("checks_failed", one)]), null);
});

test("decide: an event's ack joins the earlier acks and its own id, at most 20", () => {
	const e = at(snap({ open: [item("T1")] }), QUIET, ["a", "b", "a"]);
	assert.equal(e?.ack, `a,b,${e?.eventId}`);
	const many = Array.from({ length: 25 }, (_, i) => `id${i}`);
	const last = at(snap({ open: [item("T1")] }), QUIET, many);
	assert.deepEqual(last?.ack.split(","), [...many.slice(6), last?.eventId]);
	assert.match(last?.eventId ?? "", /^[0-9a-f]{12}$/);
});

// ---- the loop, on a fake gh ----

const made: string[] = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

type Reply = { json: unknown; vanish?: boolean } | { code: number; stderr: string };
/** A `gh` that answers its N-th call with `replies[N]`; the last reply repeats. */
function fakeGhSequence(replies: Reply[]): { gh: string; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "fake-gh-seq-"));
	made.push(dir);
	const cases = replies.map((r, i) => {
		const file = join(dir, `reply-${i}`);
		writeFileSync(file, "json" in r ? JSON.stringify(r.json) : r.stderr);
		// `vanish`: the gh answers, then deletes itself, as an uninstalled gh would be gone at the next call.
		if ("json" in r) return `${i}) cat "${file}"; ${r.vanish ? 'rm -f "$0"; ' : ""}exit 0 ;;`;
		return `${i}) cat "${file}" >&2; exit ${r.code} ;;`;
	});
	const last = replies.length - 1;
	const script = [
		"#!/bin/sh",
		`n=$(cat "${dir}/count" 2>/dev/null || echo 0)`,
		`echo $((n + 1)) > "${dir}/count"`,
		`[ "$n" -gt ${last} ] && n=${last}`,
		'case "$n" in',
		...cases,
		"esac",
	].join("\n");
	const gh = join(dir, "gh");
	writeFileSync(gh, `${script}\n`);
	chmodSync(gh, 0o755);
	return { gh, dir };
}

/** GitHub's rollup state of check runs: FAILURE if one failed, PENDING while one runs, else SUCCESS. */
function rollup(contexts: Array<Record<string, unknown>>): string {
	if (contexts.some((c) => c.conclusion === "FAILURE")) return "FAILURE";
	return contexts.some((c) => !c.conclusion) ? "PENDING" : "SUCCESS";
}

/** One gh reply that serves both the branch lookup and the PR's own query. */
function pull(parts: { head?: string; state?: string; mergeable?: string; contexts?: Array<Record<string, unknown>>; thread?: boolean; reviewedBy?: string } = {}): Reply {
	const contexts = parts.contexts ?? [{ __typename: "CheckRun", name: "test", conclusion: "SUCCESS" }];
	const node = {
		number: 48,
		url: "https://github.com/o/r/pull/48",
		state: parts.state ?? "OPEN",
		mergeable: parts.mergeable ?? "MERGEABLE",
		isCrossRepository: false,
		headRepositoryOwner: { login: "o" },
		commits: { nodes: [{ commit: { oid: parts.head ?? "aaa111", statusCheckRollup: { state: rollup(contexts), contexts: { nodes: contexts } } } }] },
		reviewThreads: parts.thread
			? { totalCount: 1, nodes: [{ id: "T1", isResolved: false, path: "a.ts", line: 3, comments: { totalCount: 1, nodes: [{ id: "C1", author: { login: "bob", __typename: "User" }, body: "Rename this.", url: "https://x/C1", createdAt: "2026-11-18T10:00:00Z" }] } }] }
			: { totalCount: 0, nodes: [] },
		author: { login: "me" },
		reviews: parts.reviewedBy
			? { totalCount: 1, nodes: [{ id: "R1", state: "COMMENTED", body: "", url: "https://x/R1", submittedAt: "2026-12-01T10:00:00Z", authorAssociation: "MEMBER", author: { login: parts.reviewedBy, __typename: "User" }, commit: { oid: parts.head ?? "aaa111" } }] }
			: { totalCount: 0, nodes: [] },
		latestOpinionatedReviews: { totalCount: 0, nodes: [] },
		comments: { totalCount: 0, nodes: [] },
	};
	return { json: { data: { viewer: { login: "me" }, repository: { pullRequests: { totalCount: 1, nodes: [node] }, pullRequest: node } } } };
}
const running = [{ __typename: "CheckRun", name: "test", conclusion: null }, { __typename: "CheckRun", name: "lint", conclusion: null }];
const oneFailed = [{ __typename: "CheckRun", name: "test", conclusion: "FAILURE" }, { __typename: "CheckRun", name: "lint", conclusion: null }];
const transient: Reply = { code: 1, stderr: "HTTP 502: Bad Gateway" };

/**
 * Runs `watch` on `replies` with a fake clock; returns the event, the sleeps and the clock at the end. Started by
 * branch, the first reply also answers the branch lookup (one more gh call), so it is given twice.
 */
async function run(replies: Reply[], opts: { number?: number; timeoutMs?: number; intervalMs?: number; modes?: Parameters<typeof watch>[0]["modes"] } = {}) {
	const fake = fakeGhSequence(opts.number === undefined ? [replies[0]!, ...replies] : replies);
	let clock = 0;
	const sleeps: number[] = [];
	const event = await watch({
		dir: fake.dir,
		branch: "feat/x",
		number: opts.number,
		timeoutMs: opts.timeoutMs ?? 3_600_000,
		intervalMs: opts.intervalMs ?? 30_000,
		quietMs: QUIET,
		gh: fake.gh,
		config: {},
		modes: opts.modes,
		now: () => clock,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock += ms;
		},
	});
	return { event, sleeps, clock };
}

test("watch: pending then one failed → checks_failed after one sleep of intervalMs", async () => {
	const r = await run([pull({ contexts: running }), pull({ contexts: oneFailed })]);
	assert.deepEqual([r.event.event, r.event.checks.failed, r.event.checks.pending, r.sleeps], ["checks_failed", ["test"], 1, [30_000]]);
});

test("watch: OPEN then MERGED → merged", async () => {
	const r = await run([pull({ contexts: running }), pull({ state: "MERGED", contexts: running })], { number: 48 });
	assert.equal(r.event.event, "merged");
});

test("watch: a new head resets the quiet period (review focus 2)", async () => {
	const r = await run([...Array.from({ length: 11 }, () => pull({ head: "aaa111" })), pull({ head: "bbb222" })], { intervalMs: 10_000 });
	assert.deepEqual([r.event.event, r.event.head, r.clock], ["ready", "bbb222", 230_000]);
});

test("watch: two transient errors then success keep watching; three in a row → blocked transient (review focus 4)", async () => {
	const r = await run([pull({ contexts: running }), transient, transient, pull({ contexts: running }), transient, transient, transient]);
	assert.deepEqual([r.event.event, r.event.reason], ["blocked", "transient: gh failed: HTTP 502: Bad Gateway"]);
	assert.deepEqual(r.sleeps, [30_000, 30_000, 60_000, 30_000, 30_000, 60_000]);
});

test("watch: gh not authenticated mid-watch → blocked at once", async () => {
	const r = await run([pull({ contexts: running }), { code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" }]);
	assert.deepEqual([r.event.event, r.event.reason, r.sleeps.length], ["blocked", "gh is not authenticated", 1]);
	assert.equal(r.event.pr, 48, "the event still names the PR");
});

test("watch: a transient error on the first read by number backs off like any other (R2)", async () => {
	const r = await run([transient, pull({ state: "MERGED" })], { number: 48 });
	assert.deepEqual([r.event.event, r.sleeps], ["merged", [30_000]]);
});

test("watch: gh gone mid-watch → blocked at once (R11)", async () => {
	const r = await run([{ ...(pull({ contexts: running }) as { json: unknown }), vanish: true }], { number: 48 });
	assert.deepEqual([r.event.event, r.event.reason, r.sleeps.length], ["blocked", "gh not found", 1]);
});

test("watch: no open PR at start → blocked", async () => {
	const r = await run([{ json: { data: { viewer: { login: "me" }, repository: { pullRequests: { totalCount: 0, nodes: [] } } } } }]);
	assert.deepEqual([r.event.event, r.event.reason], ["blocked", "no open PR for branch feat/x"]);
});

test("watch: timeout → blocked timeout", async () => {
	const r = await run([pull({ contexts: running })], { timeoutMs: 100_000 });
	assert.deepEqual([r.event.event, r.event.reason, r.clock, r.sleeps], ["blocked", "timeout", 100_000, [30_000, 30_000, 30_000, 10_000]]);
});

// ---- the CLI ----

const script = resolve(import.meta.dirname, "..", "scripts", "pr-watch.ts");
function cli(fake: { dir: string }, ...args: string[]) {
	const r = spawnSync(process.execPath, [script, "--repo", fake.dir, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}` } });
	return { code: r.status, event: JSON.parse(r.stdout || "null") as { event?: string; eventId?: string; ack?: string; reason?: string } | null };
}

test("pr-watch CLI prints one event and exits 0", () => {
	const r = cli(fakeGhSequence([pull({ state: "MERGED" })]), "--pr", "48", "--no-config");
	assert.deepEqual([r.code, r.event?.event], [0, "merged"]);
});

test("pr-watch CLI: --ack with two ids suppresses both", () => {
	const fake = fakeGhSequence([pull({ contexts: oneFailed, thread: true })]);
	const first = cli(fake, "--pr", "48", "--no-config");
	assert.equal(first.event?.event, "checks_failed");
	const second = cli(fake, "--pr", "48", "--no-config", "--ack", first.event?.ack ?? "");
	assert.equal(second.event?.event, "feedback");
	const third = cli(fake, "--pr", "48", "--no-config", "--ack", second.event?.ack ?? "", "--timeout", "1", "--interval", "1");
	assert.deepEqual([third.code, third.event?.event, third.event?.reason], [0, "blocked", "timeout"]);
});

// ---- Gate modes: the server review, review-due, the watch record ----

const SERVER = { checks: "local" as const, review: "server" as const };
/** `decide` past the quiet period, with gate modes. */
const settled = (s: PrState, modes: Parameters<typeof decide>[1]["modes"], acked: string[] = []) => decide(s, { acked, headSeenAt: 0, now: QUIET, quietMs: QUIET, modes });

test("review: server waits for a review by someone other than the PR's author on the head", () => {
	const base = { author: "me", checkRuns: [] };
	assert.equal(settled(snap({ ...base, reviews: [] }), SERVER), null, "no review yet");
	assert.equal(settled(snap({ ...base, reviews: [{ author: "bob", commit: "old999", state: "APPROVED" }] }), SERVER), null, "a review of an older commit");
	assert.equal(settled(snap({ ...base, reviews: [{ author: "me", commit: "abc123", state: "COMMENTED" }] }), SERVER), null, "the author's own review");
	assert.equal(settled(snap({ ...base, reviews: [{ author: "bob", commit: "abc123", state: "COMMENTED", association: "MEMBER" }] }), SERVER)?.event, "ready");
	assert.equal(settled(snap({ ...base, reviews: [] }), { checks: "local", review: "local" })?.event, "ready", "review: local doesn't wait");
	assert.equal(settled(snap({ ...base, reviews: [] }), undefined)?.event, "ready", "no modes: as before");
});

test("review: server also counts a successful check named reviewCheck", () => {
	const modes = { ...SERVER, reviewCheck: "AI review" };
	const run = (conclusion: string) => settled(snap({ author: "me", reviews: [], checkRuns: [{ name: "AI review", conclusion }] }), modes);
	assert.equal(run("SUCCESS")?.event, "ready");
	assert.equal(run("NEUTRAL"), null);
	assert.equal(run("SKIPPED"), null);
	assert.equal(settled(snap({ author: "me", reviews: [], checkRuns: [{ name: "other", conclusion: "SUCCESS" }] }), modes), null, "another check's name");
});

test("checks: ci with review: local says review-due once per head, and ready only with a Yes on the head", () => {
	const s = snap({ author: "me", reviews: [], checkRuns: [] });
	const due = settled(s, { checks: "ci", review: "local", yesOnHead: false });
	assert.equal(due?.event, "review-due");
	assert.equal(settled(s, { checks: "ci", review: "local", yesOnHead: false }, [eventId("review-due", s)]), null, "acked: keep waiting");
	assert.notEqual(eventId("review-due", s), eventId("review-due", snap({ head: "def456" })), "per head");
	assert.equal(settled(s, { checks: "ci", review: "local", yesOnHead: true })?.event, "ready");
});

test("watch: review: server with no review ends in blocked: no-review at the timeout", async () => {
	const r = await run([pull(), pull(), pull(), pull()], { timeoutMs: 90_000, intervalMs: 30_000, modes: SERVER });
	assert.deepEqual([r.event.event, r.event.reason], ["blocked", "no-review"]);
});

test("watch records: written, read back, and settled only for the head they name", () => {
	const repo = mkdtempSync(join(tmpdir(), "watch-record-"));
	made.push(repo);
	spawnSync("git", ["init", "-q"], { cwd: repo });
	const root = mkdtempSync(join(tmpdir(), "watch-records-"));
	made.push(root);
	assert.equal(readWatchRecord(repo, 7, root), undefined);
	writeWatchRecord(repo, { pr: 7, head: "abc123", pid: 4242, at: 1 }, root);
	mkdirSync(join(repo, "sub"));
	assert.deepEqual(readWatchRecord(join(repo, "sub"), 7, root), { pr: 7, head: "abc123", pid: 4242, at: 1 }, "found from a subfolder of the repository");
	const alive = (pid: number) => pid === 4242;
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 4242, at: Date.now() }, "abc123", alive), true, "a live watcher");
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 1, at: 1 }, "abc123", alive), false, "a dead watcher with no event");
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 1, at: 1, event: "ready" }, "abc123", alive), true, "a final event for the head");
	assert.equal(watchSettled({ pr: 7, head: "old999", pid: 1, at: 1, event: "ready" }, "abc123", alive), false, "an older head");
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 1, at: 1, event: "feedback" }, "abc123", alive), false, "not a final event");
	assert.equal(watchSettled(undefined, "abc123", alive), false);
});

test("watch: yesFor is asked for each head, and onRecord hears the head being watched", async () => {
	const asked: Array<string | null> = [];
	const heads: string[] = [];
	const fake = fakeGhSequence([pull({ head: "aaa111" }), pull({ head: "aaa111" }), pull({ head: "bbb222" })]);
	let clock = 0;
	const event = await watch({
		dir: fake.dir, branch: "feat/x", timeoutMs: 3_600_000, intervalMs: 30_000, quietMs: 0, gh: fake.gh, config: {},
		modes: { checks: "ci", review: "local" },
		yesFor: (head) => (asked.push(head), head === "bbb222"),
		onRecord: (rec) => heads.push(rec.head),
		now: () => clock,
		sleep: async (ms) => { clock += ms; },
	});
	assert.equal(event.event, "review-due", "aaa111 has no Yes");
	assert.deepEqual(asked, ["aaa111"]);
	assert.deepEqual(heads, ["aaa111"]);
});

test("pr-watch script: reads the gate modes, prints no-review at its timeout, and leaves a record for the head", () => {
	const repo = mkdtempSync(join(tmpdir(), "watch-script-"));
	made.push(repo);
	for (const args of [["init", "-q", "-b", "feat/x"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "x"]]) spawnSync("git", args, { cwd: repo });
	mkdirSync(join(repo, ".pi"));
	writeFileSync(join(repo, ".pi", "guard.json"), JSON.stringify({ review: "server" }));
	const tmp = mkdtempSync(join(tmpdir(), "watch-tmp-"));
	made.push(tmp);
	const script = resolve(import.meta.dirname, "..", "scripts", "pr-watch.ts");
	const runScript = (reply: Reply) => {
		const fake = fakeGhSequence([reply]);
		const r = spawnSync(process.execPath, [script, "--repo", repo, "--pr", "48", "--timeout", "0.3", "--interval", "0.05", "--quiet", "0.001"], { encoding: "utf8", env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, TMPDIR: tmp } });
		return JSON.parse(r.stdout) as { event: string; reason: string; head: string };
	};
	const waiting = runScript(pull({ head: "aaa111" }));
	assert.deepEqual([waiting.event, waiting.reason], ["blocked", "no-review"]);
	const record = readWatchRecord(repo, 48, join(tmp, "eng-kit", "pr-watch"));
	assert.equal(record?.head, "aaa111");
	assert.equal(record?.event, "blocked");
	assert.equal(runScript(pull({ head: "aaa111", reviewedBy: "bob" })).event, "ready");
});


// ---- Round 1 fixes (0.45.0) ----

test("review: server counts a member's, collaborator's or bot's review of the head; not a stranger's, a dismissed one or the agent's own", () => {
	const base = { author: "me", login: "agent", checkRuns: [] };
	const by = (r: Record<string, unknown>) => settled(snap({ ...base, reviews: [{ author: "bob", commit: "abc123", state: "COMMENTED", association: "MEMBER", bot: false, ...r }] }), SERVER)?.event ?? null;
	assert.equal(by({}), "ready");
	assert.equal(by({ state: "APPROVED", association: "OWNER" }), "ready");
	assert.equal(by({ state: "CHANGES_REQUESTED", association: "COLLABORATOR" }), "ready");
	assert.equal(by({ association: "NONE" }), null, "a drive-by review on a public repository");
	assert.equal(by({ association: "CONTRIBUTOR" }), null);
	assert.equal(by({ association: "NONE", bot: true }), "ready", "a review bot");
	assert.equal(by({ state: "DISMISSED" }), null);
	assert.equal(by({ author: "agent" }), null, "the agent's own gh login");
});

test("watch records: a live watcher counts for any head; a stale or pid-less record doesn't", () => {
	const now = 10_000_000;
	const alive = (pid: number) => pid === 4242;
	assert.equal(watchSettled({ pr: 7, head: "old999", pid: 4242, at: now }, "abc123", alive, now), true, "it follows the PR by number and will see the new head");
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 4242, at: now - 6 * 60_000 }, "abc123", alive, now), false, "not refreshed for over 5 minutes: the pid may be another process now");
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 0, at: now }, "abc123", () => true, now), false, "kill(0) succeeds for any process group");
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: -1, at: now }, "abc123", () => true, now), false);
	assert.equal(watchSettled({ pr: 7, head: "old999", pid: 1, at: now, event: "ready" }, "abc123", alive, now), false, "a final event speaks only for its head");
});

test("watch records: a symlink planted at the record's name is replaced, not followed", () => {
	const repo = mkdtempSync(join(tmpdir(), "watch-link-"));
	made.push(repo);
	spawnSync("git", ["init", "-q"], { cwd: repo });
	const root = mkdtempSync(join(tmpdir(), "watch-link-records-"));
	made.push(root);
	const victim = join(repo, "victim.txt");
	writeFileSync(victim, "keep\n");
	writeWatchRecord(repo, { pr: 7, head: "abc123", pid: 4242, at: 1 }, root);
	const file = readdirSync(root).find((n) => n.endsWith("-7.json"))!;
	rmSync(join(root, file));
	symlinkSync(victim, join(root, file));
	writeWatchRecord(repo, { pr: 7, head: "def456", pid: 4242, at: 2 }, root);
	assert.equal(readFileSync(victim, "utf8"), "keep\n");
	assert.equal(readWatchRecord(repo, 7, root)?.head, "def456");
});

test("watch: onRecord refreshes the record on every read, not only on a new head", async () => {
	const heard: number[] = [];
	const fake = fakeGhSequence([pull({ head: "aaa111" }), pull({ head: "aaa111" }), pull({ head: "aaa111" })]);
	let clock = 0;
	await watch({
		dir: fake.dir, branch: "feat/x", timeoutMs: 90_000, intervalMs: 30_000, quietMs: 3_600_000, gh: fake.gh, config: {},
		onRecord: (rec) => heard.push(rec.at),
		now: () => clock,
		sleep: async (ms) => { clock += ms; },
	});
	assert.ok(heard.length >= 3, `heard ${heard.length} times`);
});

test("projectModes: the edition's own file in the repository's main checkout; never a parent folder's", () => {
	const ws = mkdtempSync(join(tmpdir(), "modes-ws-"));
	made.push(ws);
	mkdirSync(join(ws, ".claude"));
	writeFileSync(join(ws, ".claude", "guard.json"), JSON.stringify({ review: "server" }));
	const repo = join(ws, "a");
	mkdirSync(repo);
	for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "x"]]) spawnSync("git", args, { cwd: repo });
	assert.equal(projectModes(repo, ".claude").review, "local", "the parent folder's file is the session's business: it passes the modes");
	mkdirSync(join(repo, ".claude"));
	mkdirSync(join(repo, ".pi"));
	writeFileSync(join(repo, ".claude", "guard.json"), JSON.stringify({ checks: "ci" }));
	writeFileSync(join(repo, ".pi", "guard.json"), JSON.stringify({ review: "server" }));
	assert.deepEqual([projectModes(repo, ".claude").checks, projectModes(repo, ".claude").review], ["ci", "local"]);
	assert.deepEqual([projectModes(repo, ".pi").checks, projectModes(repo, ".pi").review], ["local", "server"]);
	spawnSync("git", ["worktree", "add", "-q", join(repo, ".worktrees", "b"), "-b", "b"], { cwd: repo });
	assert.equal(projectModes(join(repo, ".worktrees", "b"), ".claude").checks, "ci", "a worktree reads its main checkout's file");
});

test("pr-watch script: --checks, --review and --review-check override the project's file", () => {
	const repo = mkdtempSync(join(tmpdir(), "watch-modes-"));
	made.push(repo);
	for (const args of [["init", "-q", "-b", "feat/x"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "x"]]) spawnSync("git", args, { cwd: repo });
	mkdirSync(join(repo, ".pi"));
	writeFileSync(join(repo, ".pi", "guard.json"), JSON.stringify({ review: "server" }));
	const tmp = mkdtempSync(join(tmpdir(), "watch-modes-tmp-"));
	made.push(tmp);
	const script = resolve(import.meta.dirname, "..", "scripts", "pr-watch.ts");
	const fake = fakeGhSequence([pull({ head: "aaa111" })]);
	const r = spawnSync(process.execPath, [script, "--repo", repo, "--pr", "48", "--timeout", "0.3", "--interval", "0.05", "--quiet", "0.001", "--checks", "local", "--review", "local"], { encoding: "utf8", env: { ...process.env, PATH: `${fake.dir}:${process.env.PATH}`, TMPDIR: tmp } });
	assert.equal((JSON.parse(r.stdout) as { event: string }).event, "ready", "the session's review: local, not the file's server");
});

test("watch records: a record of a watcher with other gate modes doesn't speak for the session (round 2, Q1)", () => {
	const now = 10_000_000;
	const alive = () => true;
	const rec = { pr: 7, head: "abc123", pid: 4242, at: now, modes: "local/local/" };
	assert.equal(watchSettled(rec, "abc123", alive, now, "local/local/"), true);
	assert.equal(watchSettled(rec, "abc123", alive, now, "local/server/"), false);
	assert.equal(watchSettled({ ...rec, event: "ready" as const }, "abc123", alive, now, "ci/local/"), false);
	assert.equal(watchSettled({ pr: 7, head: "abc123", pid: 4242, at: now }, "abc123", alive, now, "ci/local/"), false, "a record that names no modes");
	assert.equal(modesKey({ checks: "ci", review: "server", reviewCheck: "AI review" }), "ci/server/AI review");
});

test("watch records: a records folder that is a link is neither written nor read (round 2, Q9)", () => {
	const repo = mkdtempSync(join(tmpdir(), "watch-own-"));
	made.push(repo);
	spawnSync("git", ["init", "-q"], { cwd: repo });
	const real = mkdtempSync(join(tmpdir(), "watch-own-real-"));
	made.push(real);
	const link = join(mkdtempSync(join(tmpdir(), "watch-own-link-")), "records");
	made.push(dirname(link));
	symlinkSync(real, link);
	writeWatchRecord(repo, { pr: 7, head: "abc123", pid: 4242, at: 1 }, link);
	assert.deepEqual(readdirSync(real), [], "nothing written through the link");
	// The record's own name, as a write to a real folder gives it.
	const named = mkdtempSync(join(tmpdir(), "watch-own-named-"));
	made.push(named);
	writeWatchRecord(repo, { pr: 7, head: "abc123", pid: 4242, at: 1 }, named);
	const file = readdirSync(named).find((n) => n.endsWith("-7.json"))!;
	writeFileSync(join(real, file), JSON.stringify({ pr: 7, head: "abc123", event: "ready", pid: 1, at: 1 }));
	assert.equal(readWatchRecord(repo, 7, link), undefined, "a planted record behind a link isn't read");
});

test("pr-watch script: with --pr it leaves a no-event record before its first read (round 2, Q10)", () => {
	const repo = mkdtempSync(join(tmpdir(), "watch-start-"));
	made.push(repo);
	for (const args of [["init", "-q", "-b", "feat/x"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "x"]]) spawnSync("git", args, { cwd: repo });
	const tmp = mkdtempSync(join(tmpdir(), "watch-start-tmp-"));
	made.push(tmp);
	const script = resolve(import.meta.dirname, "..", "scripts", "pr-watch.ts");
	// A gh that hangs: the first read never finishes before the script is killed.
	const dir = mkdtempSync(join(tmpdir(), "watch-start-gh-"));
	made.push(dir);
	writeFileSync(join(dir, "gh"), "#!/bin/sh\nsleep 30\n");
	chmodSync(join(dir, "gh"), 0o755);
	spawnSync(process.execPath, [script, "--repo", repo, "--pr", "48", "--checks", "ci", "--review", "local"], { encoding: "utf8", timeout: 1500, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: tmp } });
	const record = readWatchRecord(repo, 48, join(tmp, "eng-kit", "pr-watch"));
	assert.equal(record?.event, undefined);
	assert.equal(record?.modes, "ci/local/");
});

test("gitlabUnwatched: any .gitlab-ci.yml counts; a push to the base doesn't need the watch (round 2, Q3)", () => {
	const repo = mkdtempSync(join(tmpdir(), "gitlab-any-"));
	made.push(repo);
	for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "x"], ["remote", "add", "origin", "git@gitlab.example.com:o/r.git"]]) spawnSync("git", args, { cwd: repo });
	writeFileSync(join(repo, ".gitlab-ci.yml"), "test:\n  script:\n    - npm test\n");
	assert.equal(gitlabUnwatched([{ dir: repo, branch: "feat/x" }], []).length, 1, "branch pipelines count too");
	assert.equal(gitlabUnwatched([{ dir: repo, branch: "main" }], []).length, 0, "the base");
});

test("gitlabUnwatched: a push without a branch counts by the checkout's branch (round 3, T5)", () => {
	const repo = mkdtempSync(join(tmpdir(), "gitlab-plain-"));
	made.push(repo);
	for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "x"], ["remote", "add", "origin", "git@gitlab.example.com:o/r.git"]]) spawnSync("git", args, { cwd: repo });
	writeFileSync(join(repo, ".gitlab-ci.yml"), "test:\n  script:\n    - npm test\n");
	assert.equal(gitlabUnwatched([{ dir: repo }], []).length, 0, "a plain push on the base");
	spawnSync("git", ["switch", "-qc", "feat/x"], { cwd: repo });
	assert.equal(gitlabUnwatched([{ dir: repo }], []).length, 1);
});
