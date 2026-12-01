#!/usr/bin/env node
/**
 * Waits on the GitHub PR of a branch and prints one JSON event (lib/pr-watch.ts `WatchEvent`) when it needs action:
 * merged, closed, conflict, checks_failed, feedback, review-due, ready or blocked. Only reads the PR; run it in the
 * background. It waits by the project's gate modes (`checks`, `review`, `reviewCheck` in guard.json) and leaves a watch
 * record (lib/pr-watch.ts) for the hooks: the head it watches, and the final event.
 * Usage: node pr-watch.ts [--repo <dir>] [--branch <name>] [--pr <number>] [--ack <token>] [--timeout <s>]
 *        [--interval <s>] [--quiet <s>] [--no-config] [--checks local|ci] [--review local|server] [--review-check <name>]
 * The mode flags are the session's (the hooks name them); without them it reads the repository's `.pi/guard.json`.
 * `--ack` takes the `ack` of the event just handled, so the same evidence doesn't return. Defaults: timeout 3600,
 * interval 30, quiet 120 (a head's checks count as settled only after this). Always exits 0.
 */
import { resolve } from "node:path";
import { projectFeedbackConfig, projectModes } from "../extensions/lib/pr-feedback.ts";
import { resolveModes } from "../extensions/lib/modes.ts";
import { modesKey, NOTE, watch, writeWatchRecord, type WatchEvent } from "../extensions/lib/pr-watch.ts";
import { readReviews } from "../extensions/lib/reviews.ts";

function arg(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}
function seconds(name: string, fallback: number): number {
	const value = Number(arg(name));
	return (Number.isFinite(value) && value > 0 ? value : fallback) * 1000;
}

const dir = resolve(arg("--repo") ?? process.cwd());
const pr = Number(arg("--pr"));
const noConfig = process.argv.includes("--no-config");
const given = ["--checks", "--review", "--review-check"].some((f) => process.argv.includes(f));
const modes = given ? resolveModes({ checks: arg("--checks"), review: arg("--review"), reviewCheck: arg("--review-check") }) : noConfig ? undefined : projectModes(dir, ".pi");
const decidedBy = modesKey(modes ?? { checks: "local", review: "local" });
// Known PR: a record from the start, so a Stop before the first read already sees the watcher.
if (Number.isInteger(pr) && pr > 0) writeWatchRecord(dir, { pr, head: "", pid: process.pid, at: Date.now(), modes: decidedBy });
let event: WatchEvent;
try {
	event = await watch({
		dir,
		branch: arg("--branch"),
		number: Number.isInteger(pr) && pr > 0 ? pr : undefined,
		acked: (arg("--ack") ?? "").split(",").filter(Boolean),
		timeoutMs: seconds("--timeout", 3600),
		intervalMs: seconds("--interval", 30),
		quietMs: seconds("--quiet", 120),
		config: noConfig ? {} : projectFeedbackConfig(dir),
		modes: modes && { checks: modes.checks, review: modes.review, reviewCheck: modes.reviewCheck },
		// The kit reviewer's verdict for the head: a Yes, or the user's waiver, settles the local review.
		yesFor: (head) => head !== null && readReviews(dir).some((r) => r.sha === head && (r.verdict === "Yes" || r.verdict === "Waived")),
		onRecord: (rec) => writeWatchRecord(dir, rec),
	});
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	event = { schemaVersion: 1, event: "blocked", eventId: "", ack: arg("--ack") ?? "", reason: `watcher error: ${message}`, pr: null, url: null, head: null, checks: { state: null, failed: [], pending: 0, total: 0 }, open: [], problems: [], note: NOTE };
}
if (event.pr !== null && event.head !== null) writeWatchRecord(dir, { pr: event.pr, head: event.head, event: event.event, pid: process.pid, at: Date.now(), modes: decidedBy });
console.log(JSON.stringify(event, null, 2));
