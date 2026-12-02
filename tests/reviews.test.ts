import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import test, { after } from "node:test";
import { slowGit } from "./slow-git.ts";
import { branchRounds, checkFastLanding, checkGateFiles, checkReview, checkReviewDispatch, checkWaiverLaunch, checkReviewerCommand, parseReview, readReports, readReviews, recordReview, reviewChain, roundNumber, highestFindingIds, holdBack, notePr, openPrBranches, recordVerdict, reviewsDir, settlePr, touchedPrs, waiveReview, type ReviewGateOptions } from "../extensions/lib/reviews.ts";
import { blankQuoted, quotedComments, segmentFolders, stripRedirects } from "../extensions/lib/shell.ts";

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


const OPTIONS: ReviewGateOptions = { missing: "block", waiver: "reviewGate: false", verify: ["npm test", "npm run lint"] };

/** A repo with a remote: `main` pushed, then a work branch with one code commit and a task file. */
function repo(dir = temp("reviews-"), root = temp("reviews-records-"), readme = "x\n") {
	mkdirSync(dir, { recursive: true });
	const remote = temp("reviews-remote-");
	const run = (cwd: string, ...args: string[]) => {
		const r = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const git = (...args: string[]) => run(dir, ...args);
	const commit = (files: Record<string, string | null>, cwd = dir) => {
		for (const [name, content] of Object.entries(files)) {
			if (content === null) rmSync(join(cwd, name));
			else {
				mkdirSync(resolve(cwd, name, ".."), { recursive: true });
				writeFileSync(join(cwd, name), content);
			}
		}
		run(cwd, "add", "-A");
		run(cwd, "commit", "-qm", "change");
		return run(cwd, "rev-parse", "HEAD");
	};
	run(remote, "init", "-q", "--bare", "-b", "main");
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	commit({ "README.md": readme, "src/base.ts": "export const base = 1;\n" });
	git("remote", "add", "origin", remote);
	git("push", "-q", "origin", "main");
	git("remote", "set-head", "origin", "main");
	const base = git("rev-parse", "HEAD");
	git("switch", "-qc", "feat/a");
	const head = commit({ "src/a.ts": "export const a = 1;\n", "docs/tasks/2026-01-01-a.md": "# A\n" });
	let prompt = 0;
	const check = (command: string, options = OPTIONS, cwd = dir) => checkReview(command, cwd, dir, options, root);
	const review = (text: string, promptId = `p${++prompt}`, runId = "r1") => recordReview(dir, text, { promptId, run: runId }, root);
	return { dir, root, git, run, commit, head, base, check, review };
}

const report = (sha: string, verdict: string, base: string) => `### Verdict\nReviewed BASE: ${base.slice(0, 10)}\nReviewed HEAD: ${sha.slice(0, 10)}\nReady to merge: ${verdict}, one sentence.`;
const action = (d: ReturnType<typeof checkReview>) => d?.action ?? "allow";

test("parseReview reads the SHA and the worst verdict; ambiguous reports and the template line give nothing", () => {
	assert.deepEqual(parseReview(report("abc1234def", "Yes", "0000aaa")), { base: "0000aaa", sha: "abc1234def", verdict: "Yes" });
	assert.deepEqual(parseReview("**Reviewed BASE:** `0000aaa`\n**Reviewed HEAD:** `abc1234`\n**Ready to merge:** With fixes"), { base: "0000aaa", sha: "abc1234", verdict: "With fixes" });
	assert.equal(parseReview("Reviewed HEAD: abc1234\nReady to merge: Yes"), undefined, "no BASE: the range is unknown");
	assert.equal(parseReview(`${report("abc1234", "Yes", "0000aaa")}\n${report("abc1234", "Yes", "1111bbb")}`), undefined, "two BASEs");
	assert.equal(parseReview(`${report("abc1234", "Yes", "0000aaa")}\n${report("abc1234", "No", "0000aaa")}`)?.verdict, "No", "parallel reports: the worst wins");
	assert.equal(parseReview("Ready to merge: Yes"), undefined, "no SHA");
	assert.equal(parseReview(`${report("abc1234", "Yes", "0000aaa")}\n${report("def5678", "Yes", "0000aaa")}`), undefined, "two SHAs");
	assert.equal(parseReview("Reviewed HEAD: abc1234\nReady to merge: Yes / No / With fixes / Inconclusive"), undefined, "an echoed template is not a verdict");
	assert.equal(parseReview("Reviewed HEAD: abc1234\nReady to merge: Yes | No"), undefined);
});

test("no review, or a failing one, blocks a PR; a passing review of HEAD allows it", () => {
	const { head, check, review, base } = repo();
	assert.match(check("gh pr create --fill")!.reason!, /no reviewer verdict recorded .* Only the user can waive the gate \(reviewGate: false\)/);
	for (const verdict of ["No", "With fixes", "Inconclusive"]) {
		assert.equal(typeof review(report(head, verdict, base)), "object");
		assert.match(check("gh pr create --fill")!.reason!, new RegExp(`returned "${verdict}"`));
	}
	review(report(head, "Yes", base));
	assert.equal(check("gh pr create --fill"), undefined);
	assert.equal(check("git push -u origin feat/a"), undefined, "pushing a work branch is not a landing");
	assert.equal(check("gh pr create --fill", { ...OPTIONS, missing: "confirm" }), undefined);
});

test("on the base branch: pushing local commits is a landing; merging what is already upstream is not", () => {
	const { git, commit, head, check, review, base } = repo();
	assert.equal(action(check("git push origin feat/a:main")), "block");
	git("switch", "-q", "main");
	assert.equal(action(check("git merge feat/a")), "block");
	review(report(head, "Yes", base));
	assert.equal(check("git merge feat/a"), undefined);

	commit({ "src/hotfix.ts": "export const fix = 1;\n" });
	for (const push of ["git push", "git push origin main", "git push --all origin"]) assert.equal(action(check(push)), "block", push);
	git("reset", "-q", "--hard", "origin/main");
	assert.equal(check("git merge --ff-only origin/main"), undefined, "teammates' commits already on the remote base");
});

test("gh pr merge: a named branch is checked, a number or URL asks; --head names the branch", () => {
	const { git, head, check, review, base } = repo();
	git("switch", "-q", "main");
	assert.equal(action(check("gh pr merge feat/a --squash")), "block");
	assert.equal(check("gh pr merge 12 --squash")?.action, "confirm");
	assert.equal(check("gh pr merge https://github.com/o/r/pull/12")?.action, "confirm");
	assert.equal(action(check("gh pr create --head feat/a --fill")), "block");
	assert.equal(action(check("glab mr create --source-branch=feat/a")), "block");
	review(report(head, "Yes", base));
	assert.equal(check("gh pr merge feat/a --squash"), undefined);
	assert.equal(check("gh pr create --head feat/a --fill"), undefined);
});

test("a commit or HEAD move chained before a landing is refused: land it as its own command", () => {
	const { head, check, review, base } = repo();
	review(report(head, "Yes", base));
	assert.match(check("git commit -am fix && gh pr create --fill")!.reason!, /Run the landing as its own command/);
	assert.equal(action(check("git switch main && git merge feat/a")), "block");
	assert.equal(check("git add -A && git commit -m x && git push -u origin feat/a"), undefined, "no landing: nothing to refuse");
});

test("cd and git -C are followed: a worktree's branch is checked where the command runs", () => {
	const { dir, git, run, commit, check, review, base } = repo();
	const wt = join(dir, ".worktrees", "b");
	git("worktree", "add", "-q", "-b", "feat/b", wt, "main");
	const b = commit({ "src/b.ts": "export const b = 1;\n" }, wt);
	assert.match(check(`cd ${wt} && gh pr create --fill`)!.reason!, new RegExp(`no reviewer verdict recorded for ${b.slice(0, 7)}`));
	review(report(b, "Yes", base));
	assert.equal(check(`cd .worktrees/b && gh pr create --fill`), undefined, "relative cd from the project");
	assert.equal(check(`git -C ${wt} push origin HEAD:main`), undefined);
	assert.equal(check("gh pr create --fill", OPTIONS, wt), undefined, "the session cwd is the worktree");
	assert.equal(action(check("gh pr create --fill")), "block", "the main checkout's feat/a is still unreviewed");
	run(wt, "status");
});

test("parallel reviewers of one prompt combine to the worst verdict; a later prompt replaces it", () => {
	const { dir, root, head, review, base } = repo();
	review(report(head, "Yes", base), "p1", "a1");
	review(report(head, "No", base), "p1", "a2");
	assert.equal(readReviews(dir, root)[0]?.verdict, "No", "no run overwrites another");
	review(report(head, "Yes", base), "p1", "a3");
	assert.equal(readReviews(dir, root)[0]?.verdict, "No", "the same prompt can't overturn it");
	review(report(head, "Yes", base), "p2", "a1");
	assert.equal(readReviews(dir, root)[0]?.verdict, "Yes");
	assert.equal(readReviews(dir, root)[0]?.sha, head, "the SHA is stored in full");
	assert.match(String(review(report("0000000", "Yes", base))), /not a commit/);
});

test("shell writes to the gate's own files: records are blocked, the guard config asks, reads pass", () => {
	const project = temp("gate-files-");
	mkdirSync(join(project, ".pi"));
	const guard = ".pi/guard.json";
	const check = (command: string) => checkGateFiles(command, project, project, guard)?.action ?? "allow";
	const records = join(tmpdir(), "eng-kit", "reviews");
	assert.equal(check(`echo '{}' > ${records}/x/y.json`), "block");
	assert.equal(check(`cd ${join(tmpdir(), "eng-kit")} && echo x > reviews/h/y.json`), "block", "cd is followed");
	assert.equal(check(`cd ${join(tmpdir(), "eng-kit", "reviews", "not-yet")} && echo x > y.json`), "block", "into a folder that doesn't exist yet");
	assert.equal(check(`grep -rn eng-kit/reviews lib/`), "allow", "reading is fine");
	assert.equal(check(`ls ${records}`), "allow");
	for (const write of [`echo '{"reviewGate":false}' > .pi/guard.json`, "sed -i '' s/x/y/ ./.pi/guard.json", "cat new.json > .pi/guard.json", "jq . x | tee .pi/guard.json", "git checkout main -- .pi/guard.json", "git restore -s HEAD~1 .pi/guard.json", "cd .pi && sed -i '' s/a/b/ guard.json", "(cd .pi && sed -i '' s/a/b/ guard.json)"]) {
		assert.equal(check(write), "confirm", write);
	}
	for (const read of ["cat .pi/guard.json", "git diff .pi/guard.json", "git log -p .pi/guard.json", "npm test"]) assert.equal(check(read), "allow", read);
});

test("HEAD pushes, whitespace and binary changes, and directories the guard can't follow", () => {
	const { dir, git, commit, head, check, review, base } = repo();
	review(report(head, "Yes", base));
	const pyReviewed = commit({ "src/job.py": "if ok:\n    run()\nclean()\n" });
	review(report(pyReviewed, "Yes", base));
	assert.equal(check("gh pr create --fill"), undefined);
	commit({ "src/job.py": "if ok:\n    run()\n    clean()\n" });
	assert.equal(action(check("gh pr create --fill")), "block", "an indentation change is a code change");
	const binReviewed = commit({ "src/job.py": "if ok:\n    run()\nclean()\n", "bin/tool.bin": "\u0000\u0001" });
	review(report(binReviewed, "Yes", base));
	commit({ "bin/tool.bin": "\u0000\u0002" });
	assert.equal(action(check("gh pr create --fill")), "block", "a changed binary is a code change");

	for (const unknown of [`cd "$WT" && gh pr create`, "cd $(git rev-parse --show-toplevel) && gh pr create", "cd ~/no-such-dir-xyz && gh pr create", "(cd .worktrees/none && gh pr create)", "gh pr merge feat/a -R o/r"]) {
		assert.equal(action(check(unknown)), "block", unknown);
	}
	git("switch", "-q", "main");
	commit({ "src/hotfix.ts": "export const fix = 1;\n" });
	for (const push of ["git push origin HEAD", "git push -u origin HEAD", "git push origin @", "git push origin HEAD:main"]) assert.equal(action(check(push)), "block", push);
	for (const push of ["(git push origin HEAD:main)", "echo $(git push origin HEAD:main)", "echo `git push origin HEAD:main`", "git send-pack origin HEAD:main", "git http-push origin HEAD:main"]) assert.equal(action(check(push)), "block", push);
	assert.equal(action(check("git branch -f main feat/a && git push origin main")), "block", "a ref move before a push");
	assert.equal(action(check("git fetch . feat/a:main && git push origin main")), "block");
	assert.equal(check("git status && git fetch origin"), undefined);
	assert.ok(dir);
});

test("a failed run spoils only its commit; merge -m values are not refs", () => {
	const { dir, root, git, commit, head, check, review, base } = repo();
	review(report(head, "Yes", base), "p3", "a");
	recordVerdict(dir, head, "Inconclusive", { promptId: "p3", run: "b" }, root);
	assert.equal(readReviews(dir, root)[0]?.verdict, "Inconclusive", "a parallel run that failed on the same commit counts against it");
	const fixed = commit({ "src/a.ts": "export const a = 3;\n" });
	review(report(fixed, "Yes", base), "p3", "c");
	assert.equal(readReviews(dir, root)[0]?.verdict, "Yes", "a re-review of a later commit in the same prompt is unaffected");
	git("switch", "-q", "main");
	assert.equal(check("git merge -m 'land a' feat/a"), undefined, "the -m value is not a ref");
});
test("a PR merge checks the remote head too; glab -s names the branch", () => {
	const { dir, git, run, commit, head, check, review, base } = repo();
	git("push", "-q", "origin", "feat/a");
	review(report(head, "Yes", base));
	const clone = temp("reviews-clone-");
	run(clone, "clone", "-q", "-b", "feat/a", git("remote", "get-url", "origin"), ".");
	run(clone, "config", "user.email", "o@example.com");
	run(clone, "config", "user.name", "o");
	commit({ "src/other.ts": "export const o = 1;\n" }, clone);
	run(clone, "push", "-q", "origin", "feat/a");
	git("fetch", "-q", "origin");
	git("switch", "-q", "main");
	assert.equal(action(check("gh pr merge feat/a")), "block", "origin/feat/a has a commit nobody reviewed");
	assert.equal(action(check("glab mr create -s feat/a")), "block");
	git("switch", "-q", "feat/a");
	assert.equal(action(check("gh pr merge")), "block", "no argument: the current branch, local and remote");
	assert.ok(dir);
});

test("before a landing: read-only steps and the project's verify commands may run; anything else may not", () => {
	const { head, check, review, base } = repo();
	review(report(head, "Yes", base));
	for (const ok of ["npm test && gh pr create --fill", "npm run lint && npm test && gh pr create", "git log --oneline | head -5 && gh pr create --fill", "(cd src && ls) && gh pr create --fill", `(cd ${tmpdir()} && ls) && gh pr create --fill`]) {
		assert.equal(check(ok), undefined, ok);
	}
	for (const bad of ["npm run build && gh pr create", "npm version patch && gh pr create", "popd && gh pr create", "rg --pre ./commit.sh x . && gh pr create", "rg --pre=sh x . && gh pr create"]) assert.equal(action(check(bad)), "block", bad);
});

test("gate files: reads with stderr redirects, jq and unrelated mentions pass; the records folder is matched exactly", () => {
	const project = temp("gate-files-");
	mkdirSync(join(project, ".pi"));
	const check = (command: string) => checkGateFiles(command, project, project, ".pi/guard.json")?.action ?? "allow";
	for (const read of ["grep -rn eng-kit/reviews src 2>/dev/null", "cat .pi/guard.json 2>&1", "jq . .pi/guard.json", "git commit -m 'eng-kit/reviews: tidy'"]) assert.equal(check(read), "allow", read);
	assert.equal(check("echo x > $TMPDIR/eng-kit/reviews/h/a.json"), "block");
	assert.equal(check("rm -rf ${TMPDIR}/eng-kit/reviews"), "block");
	assert.equal(check("cat .pi/guard.json | jq . > /tmp/x.json && cp /tmp/x.json .pi/guard.json"), "confirm");
});

test("redirected verify commands may precede a landing; a nested subshell fails closed", () => {
	const { head, check, review, base } = repo();
	review(report(head, "Yes", base));
	for (const ok of ["npm test 2>&1 && gh pr create --fill", "npm test 2>&1 | tail -20 && gh pr create --fill", "npm test >/dev/null && gh pr create"]) assert.equal(check(ok), undefined, ok);
	assert.equal(action(check("(cd src && (cd .. && ls)) && gh pr create")), "block");
});

test("redirections are stripped outside quotes only: a > in a commit message is text", () => {
	assert.equal(stripRedirects("npm test 2>&1 | tail -20").replace(/\s+/g, " ").trim(), "npm test | tail -20");
	assert.equal(stripRedirects("npm test &>/dev/null && x").replace(/\s+/g, " ").trim(), "npm test && x");
	assert.equal(stripRedirects("(npm test > out.log) && x").replace(/\s+/g, " ").trim(), "(npm test ) && x");
	assert.equal(stripRedirects(`git commit -m "a -> b" && gh pr create`), `git commit -m "a -> b" && gh pr create`);
	assert.equal(stripRedirects("git commit -m 'Map<K, V>' && x"), "git commit -m 'Map<K, V>' && x");

	const { dir, git, commit, check } = repo();
	for (const sneaky of [`git commit -qm "fix: a -> b" && gh pr create --fill`, `git commit -qm "use Map<K, V>" && gh pr create`, `git commit -am "x=>y" && git push origin HEAD:main`, `echo "x>y"; gh pr create --fill`]) {
		assert.equal(action(check(sneaky)), "block", sneaky);
	}
	const wt = join(dir, ".worktrees", "r");
	git("worktree", "add", "-q", "-b", "feat/r", wt, "main");
	commit({ "src/r.ts": "export const r = 1;\n" }, wt);
	assert.equal(action(check(`(cd ${wt} && npm test > out.log) && gh pr create --fill`)), "block", "a redirect target ends at the closing parenthesis");
});

test("a verdict covers exactly the reviewed commit: any change after it needs a new review", () => {
	const { git, commit, head, check, review, base } = repo();
	review(report(head, "Yes", base));
	assert.equal(check("gh pr create --fill"), undefined);
	const changes: Array<[string, () => void]> = [
		["deleting the task file", () => commit({ "docs/tasks/2026-01-01-a.md": null })],
		["a docs edit", () => commit({ "docs/guide.md": "x\n" })],
		["a CHANGELOG edit", () => commit({ "CHANGELOG.md": "- a\n" })],
		["an amend", () => git("commit", "-q", "--amend", "-m", "reworded")],
	];
	for (const [what, change] of changes) {
		git("reset", "-q", "--hard", head);
		change();
		assert.match(check("gh pr create --fill")!.reason!, /no reviewer verdict recorded|changed after/, what);
	}
	git("reset", "-q", "--hard", head);
	assert.equal(check("gh pr create --fill"), undefined, "back on the reviewed commit");
});

test("a rebase onto a newer base needs a new review", () => {
	const { git, commit, head, check, review, base } = repo();
	review(report(head, "Yes", base));
	git("switch", "-q", "main");
	commit({ "src/base.ts": "export const base = 2;\n" });
	git("push", "-q", "origin", "main");
	git("switch", "-q", "feat/a");
	git("rebase", "-q", "main");
	assert.equal(action(check("gh pr create --fill")), "block");
	review(report(git("rev-parse", "HEAD"), "Yes", base));
	assert.equal(check("gh pr create --fill"), undefined, "the rebased commit, reviewed");
});

test("a docs-only branch is reviewed like any other; reviewing another branch doesn't forget this one", () => {
	const { git, commit, head, check, review, base } = repo();
	review(report(head, "Yes", base));
	git("switch", "-qc", "docs/b", "main");
	const docs = commit({ "docs/guide.md": "x\n" });
	assert.equal(action(check("gh pr create --fill")), "block");
	assert.equal(check("gh pr create --fill", { ...OPTIONS, missing: "confirm" })?.action, "confirm");
	review(report(docs, "Yes", base));
	assert.equal(check("gh pr create --fill"), undefined);
	git("switch", "-q", "feat/a");
	assert.equal(check("gh pr create --fill"), undefined, "feat/a's own review still stands");
});

test("nothing new to land needs no review", () => {
	const { git, check } = repo();
	git("switch", "-qc", "empty", "main");
	assert.equal(check("gh pr create --fill"), undefined, "a branch at the base lands nothing");
});

test("commits on the base count as landed only against the push remote's tracking branch, never the local base", () => {
	const { dir, git, run, commit, check } = repo();
	const other = temp("reviews-github-");
	run(other, "init", "-q", "--bare", "-b", "main");
	git("remote", "add", "github", other);
	git("switch", "-q", "main");
	commit({ "src/hotfix.ts": "export const fix = 1;\n" });
	for (const push of ["git push github main", "git push github HEAD:main"]) assert.equal(action(check(push)), "block", `${push}: no github/main to compare with`);
	git("push", "-q", "github", "main");
	git("fetch", "-q", "github");
	assert.equal(check("git push github main"), undefined, "already on github/main");
	assert.equal(action(check("git push origin main")), "block", "not on origin/main yet");
	assert.ok(dir);
});

test("a Yes whose BASE is not on the remote base and has no covered record of its own does not cover HEAD", () => {
	const { git, commit, head, check, review } = repo();
	const second = commit({ "src/a2.ts": "export const a2 = 1;\n" });
	review(report(second, "Yes", head));
	for (const landing of ["gh pr create --fill", "git push origin feat/a:main"]) {
		assert.match(String(check(landing)?.reason), /does not cover/, landing);
	}
	git("switch", "-q", "main");
	assert.match(String(check("git merge feat/a")?.reason), /does not cover/, "a merge into the base");
});

test("a repeat round chains to a covered earlier round at any verdict", () => {
	const { commit, head, base, check, review } = repo();
	review(report(head, "No", base));
	const fixed = commit({ "src/a.ts": "export const a = 2;\n" });
	review(report(fixed, "Yes", head));
	assert.equal(check("gh pr create --fill"), undefined);
});

test("a rebase breaks the chain: the earlier round's commit is no longer an ancestor", () => {
	const { git, commit, head, base, check, review } = repo();
	review(report(head, "Yes", base));
	git("switch", "-q", "main");
	commit({ "src/base.ts": "export const base = 2;\n" });
	git("push", "-q", "origin", "main");
	git("switch", "-q", "feat/a");
	git("rebase", "-q", "main");
	review(report(git("rev-parse", "HEAD"), "Yes", head));
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/);
});

test("an empty range covers nothing", () => {
	const { head, check, review } = repo();
	review(report(head, "Yes", head));
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/);
});

test("records written before Reviewed BASE existed cover nothing", () => {
	const { dir, root, head, check } = repo();
	const folder = reviewsDir(dir, root);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	writeFileSync(join(folder, `${head}.old.r.json`), JSON.stringify({ sha: head, verdict: "Yes", promptId: "old", at: Date.now() }));
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/);
});

test("a chain of 20 rounds covers the branch; a 21st link is refused", () => {
	const { commit, head, base, check, review } = repo();
	review(report(head, "Yes", base));
	let previous = head;
	for (let i = 2; i <= 20; i++) {
		const next = commit({ "src/a.ts": `export const a = ${i};\n` });
		review(report(next, "Yes", previous));
		previous = next;
	}
	assert.equal(check("gh pr create --fill"), undefined, "20 rounds");
	const last = commit({ "src/a.ts": "export const a = 21;\n" });
	review(report(last, "Yes", previous));
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/, "21 rounds");
});

test("without a tracking ref the local base anchors the chain; with one, the local base does not", () => {
	const { git, commit, head, check, review } = repo();
	git("switch", "-q", "main");
	const local = commit({ "src/local.ts": "export const l = 1;\n" });
	git("switch", "-q", "feat/a");
	git("rebase", "-q", "main");
	const rebased = git("rev-parse", "HEAD");
	review(report(rebased, "Yes", local));
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/, "origin/main exists: an unpushed local main is not reviewed code");
	git("remote", "remove", "origin");
	assert.equal(check("git merge feat/a", OPTIONS), undefined, "on feat/a: merging into feat/a itself lands nothing");
	git("switch", "-q", "main");
	assert.equal(check("git merge feat/a"), undefined, "no remote: the local base is all there is");
	assert.ok(head);
});

test("after the agent opens a PR, pushing a new unreviewed commit to its branch is refused until it is reviewed", () => {
	const { dir, root, commit, head, base, check, review } = repo();
	review(report(head, "Yes", base));
	assert.equal(check("git push -u origin feat/a"), undefined, "no PR yet: a work-branch push");
	notePr(dir, "t1", "gh pr create --fill", dir, root);
	settlePr(dir, "t1", true, root);
	const next = commit({ "src/a.ts": "export const a = 2;\n" });
	for (const push of ["git push", "git push -u origin feat/a", "git push origin HEAD"]) assert.match(String(check(push)?.reason), /no reviewer verdict recorded/, push);
	review(report(next, "Yes", head));
	assert.equal(check("git push"), undefined, "the new commit, reviewed");
});

/** A folder outside git holding two `repo()` repositories, `a` and `b`, that share one record store. */
function workspaceRepos() {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	const b = repo(join(ws, "b"), root, "b\n");
	const ids = { promptId: "p1", run: "r1" };
	const check = (command: string) => checkReview(command, ws, ws, OPTIONS, root);
	return { ws, root, a, b, ids, check };
}

test("in a workspace, a repository's waiver lifts the review gate for its landings only", () => {
	const { ws, root } = workspaceRepos();
	const options: ReviewGateOptions = { ...OPTIONS, waived: (checkout) => checkout === join(ws, "a") };
	assert.equal(checkReview("cd a && gh pr create", ws, ws, options, root), undefined);
	assert.equal(checkReview("cd b && gh pr create", ws, ws, options, root)?.action, "block");
});

test("in a workspace, a landing whose folder the guard can't tell is held before any waiver", () => {
	const { ws, root } = workspaceRepos();
	const repoOf = (dir: string) => [join(ws, "a"), join(ws, "b")].find((r) => dir === r || dir.startsWith(`${r}/`));
	const options: ReviewGateOptions = { ...OPTIONS, workspace: true, repoOf, waived: (checkout) => checkout === join(ws, "b") };
	assert.equal(checkReview("Set-Location a; gh pr create --fill", ws, ws, { ...options, powershell: true }, root)?.action, "block");
	const reason = checkReview("cd b && GIT_DIR=../a/.git gh pr create -H feat/a", ws, ws, options, root)?.reason;
	assert.match(String(reason), /can't tell which checkout/);
	assert.equal(checkReview("cd b && gh pr create --fill", ws, ws, options, root), undefined, "b's own waiver still holds");
});

test("in a workspace, the review gate holds a PR that names its repository, starts outside git, or runs in a nested checkout", () => {
	const { ws, root, a } = workspaceRepos();
	const repoOf = (dir: string) => [join(ws, "a"), join(ws, "b")].find((r) => dir === r || dir.startsWith(`${r}/`));
	const options: ReviewGateOptions = { ...OPTIONS, workspace: true, repoOf, waived: (checkout) => checkout.startsWith(join(ws, "b")) };
	const held = (command: string) => checkReview(command, ws, ws, options, root)?.action;
	assert.equal(held("GH_REPO=org/a gh pr create -H feat/a --fill"), "block", "from the workspace folder");
	assert.equal(held("gh pr merge https://github.com/org/a/pull/7 --squash"), "block");
	assert.equal(held("cd b && GH_REPO=org/a gh pr create -H feat/a --fill"), "block", "b's waiver doesn't cover a");
	assert.equal(spawnSync("git", ["-C", a.dir, "worktree", "add", "-q", join(ws, "b", "wt"), "-b", "feat/w"], { encoding: "utf8" }).status, 0);
	assert.equal(held("cd b/wt && gh pr create --fill"), "block", "a worktree of a inside b isn't b");
	assert.equal(held("cd b && gh pr create --fill"), undefined, "b's own PR, waived");
	assert.equal(spawnSync("git", ["-C", join(ws, "b"), "worktree", "add", "-q", join(ws, "b", ".worktrees", "x"), "-b", "feat/bx"], { encoding: "utf8" }).status, 0);
	assert.equal(held("cd b/.worktrees/x && gh pr create --fill"), undefined, "b's own worktree is b: waived");
});

test("in a workspace, GH_REPO in quotes or in the guard's environment holds a PR", () => {
	const { ws, root } = workspaceRepos();
	const repoOf = (dir: string) => [join(ws, "a"), join(ws, "b")].find((r) => dir === r || dir.startsWith(`${r}/`));
	const options: ReviewGateOptions = { ...OPTIONS, workspace: true, repoOf, waived: (checkout) => checkout.startsWith(join(ws, "b")) };
	assert.equal(checkReview('cd b && env "GH_REPO=org/a" gh pr create -H feat/a --fill', ws, ws, options, root)?.action, "block");
	const saved = process.env.GH_REPO;
	process.env.GH_REPO = "org/a";
	try {
		assert.equal(checkReview("cd b && gh pr create --fill", ws, ws, options, root)?.action, "block");
	} finally {
		if (saved === undefined) delete process.env.GH_REPO;
		else process.env.GH_REPO = saved;
	}
});

test("a workspace records the verdict in the repository that has the commit", () => {
	const { ws, root, a, b, ids } = workspaceRepos();
	assert.equal(typeof recordReview(ws, report(a.head, "Yes", a.base), ids, root), "object");
	assert.deepEqual(readReviews(a.dir, root).map((r) => [r.sha, r.verdict]), [[a.head, "Yes"]]);
	assert.deepEqual(readReviews(b.dir, root), [], "the other repository has no such commit");
});

test("in a workspace, clones of one history both record the verdict", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "b")]).status, 0);
	assert.equal(typeof recordReview(ws, report(a.head, "Yes", a.base), { promptId: "p1", run: "r1" }, root), "object");
	assert.equal(readReviews(a.dir, root)[0]?.sha, a.head);
	assert.equal(readReviews(join(ws, "b"), root)[0]?.sha, a.head);
});

test("in a workspace, a SHA in no repository names them, and HEAD records on each repository's HEAD", () => {
	const { ws, root, a, b, ids } = workspaceRepos();
	assert.equal(recordReview(ws, report("1234567", "Yes", a.base), ids, root), "Reviewed HEAD 1234567 is not a commit in any repository here (a, b)");
	assert.equal(typeof recordVerdict(ws, "HEAD", "Inconclusive", ids, root), "object");
	assert.deepEqual(readReviews(a.dir, root).map((r) => [r.sha, r.verdict]), [[a.head, "Inconclusive"]]);
	assert.deepEqual(readReviews(b.dir, root).map((r) => [r.sha, r.verdict]), [[b.head, "Inconclusive"]]);
});

test("in a workspace, a PR from a repository passes with its Yes and is refused without one", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	assert.match(String(check("cd a && gh pr create --fill")?.reason), /no reviewer verdict recorded/);
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	assert.equal(check("cd a && gh pr create --fill"), undefined);
});

test("in a workspace, a PR branch is gated in its own repository only", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	notePr(ws, "t1", "cd a && gh pr create --fill", ws, root);
	settlePr(ws, "t1", true, root);
	a.commit({ "src/a.ts": "export const a = 2;\n" });
	assert.match(String(check("git -C a push origin feat/a")?.reason), /no reviewer verdict recorded/, "a new commit on a's PR branch");
	assert.equal(check("git -C b push origin feat/a"), undefined, "b's own feat/a has no PR");
});

test("in a workspace, a reviewed push to a repository's PR branch passes", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	notePr(ws, "t1", "cd a && gh pr create --fill", ws, root);
	settlePr(ws, "t1", true, root);
	assert.equal(check("git -C a push origin feat/a"), undefined);
});

test("in a workspace, a PR branch is found from a worktree of its repository outside the folder", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	notePr(ws, "t1", "cd a && gh pr create --fill", ws, root);
	settlePr(ws, "t1", true, root);
	a.git("switch", "-q", "main");
	const wt = join(temp("reviews-wt-"), "a");
	a.git("worktree", "add", "-q", wt, "feat/a");
	const next = a.commit({ "src/a.ts": "export const a = 2;\n" }, wt);
	assert.match(String(check(`git -C ${wt} push origin feat/a`)?.reason), new RegExp(`no reviewer verdict recorded for ${next.slice(0, 7)}`));
});

test("in a workspace, a PR branch registered in the folder's own store (0.33.0) still gates a repository's push", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	mkdirSync(reviewsDir(ws, root), { recursive: true, mode: 0o700 });
	writeFileSync(join(reviewsDir(ws, root), "prs.json"), JSON.stringify({ "feat/a": Date.now() }));
	a.commit({ "src/a.ts": "export const a = 2;\n" });
	assert.match(String(check("git -C a push origin feat/a")?.reason), /no reviewer verdict recorded/);
});

test("in a workspace, clones of one history don't share PR branches", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", "-b", "feat/a", a.dir, join(ws, "b")]).status, 0);
	a.run(join(ws, "b"), "remote", "set-head", "origin", "main");
	a.run(join(ws, "b"), "config", "user.email", "t@example.com");
	a.run(join(ws, "b"), "config", "user.name", "t");
	recordReview(ws, report(a.head, "Yes", a.base), { promptId: "p1", run: "r1" }, root);
	notePr(ws, "t1", "cd a && gh pr create --fill", ws, root);
	settlePr(ws, "t1", true, root);
	a.commit({ "src/a.ts": "export const a = 2;\n" }, join(ws, "b"));
	assert.equal(checkReview("git -C b push origin feat/a", ws, ws, OPTIONS, root), undefined, "b's feat/a has no PR");
});

test("in a workspace, a short SHA names the commit it abbreviates, not a ref of that name elsewhere", () => {
	const { ws, root, a, b, ids } = workspaceRepos();
	b.git("branch", a.head.slice(0, 10));
	b.git("branch", a.base.slice(0, 10));
	assert.equal(typeof recordReview(ws, report(a.head, "Yes", a.base), ids, root), "object");
	assert.deepEqual(readReviews(b.dir, root), [], "b's branch named like a's SHA gets nothing");
});

test("in a workspace, a store that can't be written doesn't stop the others", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "b")]).status, 0);
	writeFileSync(reviewsDir(a.dir, root), "not a folder");
	assert.equal(typeof recordReview(ws, report(a.head, "Yes", a.base), { promptId: "p1", run: "r1" }, root), "object");
	assert.equal(readReviews(join(ws, "b"), root)[0]?.sha, a.head);
});

test("in a workspace, a verdict short of Yes that misses a repository is recorded where it can and names the miss", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "b")]).status, 0);
	writeFileSync(reviewsDir(a.dir, root), "not a folder");
	const result = recordVerdict(ws, a.head, "No", { promptId: "p1", run: "r1" }, root, { report: "the findings" });
	assert.equal(typeof result, "object");
	assert.match(String((result as { missed?: string }).missed), /could not write/);
	assert.equal(readReviews(join(ws, "b"), root)[0]?.verdict, "No", "the others still get it, with its report");
});

test("in a workspace, a lookup that runs out of time in a repository makes a verdict short of Yes name the miss", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "b")]).status, 0);
	const { restore } = slowGit(realpathSync(join(ws, "b")), "rev-parse", 8);
	try {
		const result = recordVerdict(ws, a.head, "Inconclusive", { promptId: "p1", run: "r1" }, root);
		assert.match(String((result as { missed?: string }).missed), /in time/);
	} finally {
		restore();
	}
});

test("in a workspace, one slow repository doesn't keep a verdict from the repositories after it", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	repo(join(ws, "b"), root, "b\n");
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	const { restore } = slowGit(realpathSync(join(ws, "b")), "rev-parse", 8);
	try {
		recordVerdict(ws, a.head, "No", { promptId: "p1", run: "x" }, root);
	} finally {
		restore();
	}
	assert.equal(readReviews(join(ws, "c"), root)[0]?.verdict, "No", "c is searched in its own share of the time");
});

test("holdBack: after a verdict missed a repository, an Inconclusive holds the commit back there, so a parallel Yes can't stand alone", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	recordVerdict(ws, a.head, "Yes", { promptId: "p1", run: "y" }, root, { base: a.base });
	const slow = slowGit(realpathSync(join(ws, "c")), "rev-parse", 8);
	let missed: string | undefined;
	try {
		const result = recordVerdict(ws, a.head, "No", { promptId: "p1", run: "x" }, root);
		missed = typeof result === "string" ? result : result.missed;
	} finally {
		slow.restore();
	}
	assert.match(String(missed), /in time/);
	assert.equal(holdBack(ws, a.head, { promptId: "p1", run: "x-held" }, root), undefined, "the second try reaches it");
	assert.equal(readReviews(join(ws, "c"), root)[0]?.verdict, "Inconclusive", "the prompt's worst verdict in c");
});

test("holdBack: for a commit that was found it holds back only that commit, and names a repository it still missed", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	const b = repo(join(ws, "b"), root, "b\n");
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	writeFileSync(reviewsDir(a.dir, root), "not a folder");
	assert.match(String(holdBack(ws, a.head, { promptId: "p1", run: "x-held" }, root)), /could not write/);
	assert.deepEqual(readReviews(b.dir, root), [], "an unrelated repository's HEAD is not held back");
	assert.equal(readReviews(join(ws, "c"), root)[0]?.verdict, "Inconclusive");
});

test("holdBack: a repository that times out again is named, not taken as held", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	// Only the commit's lookup hangs: c answers everything else, so nothing but the timeout can keep it unheld.
	const slow = slowGit(realpathSync(join(ws, "c")), a.head, 8);
	try {
		assert.match(String(holdBack(ws, a.head, { promptId: "p1", run: "x-held" }, root)), /in time/);
	} finally {
		slow.restore();
	}
	assert.equal(readReviews(a.dir, root)[0]?.verdict, "Inconclusive");
	assert.deepEqual(readReviews(join(ws, "c"), root), [], "c was never reached");
});

test("recordVerdict: a commit found in one repository is recorded there even when another repository uses up the lookup's time", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	const slow = slowGit(realpathSync(join(ws, "c")), a.head, 8);
	let result: unknown;
	try {
		result = recordVerdict(ws, a.head, "No", { promptId: "p1", run: "x" }, root, { deadline: Date.now() + 3000 });
	} finally {
		slow.restore();
	}
	assert.match(String((result as { missed?: string }).missed), /in time/, "c is a miss");
	assert.equal(readReviews(a.dir, root)[0]?.verdict, "No", "a, found first, still gets its record");
});

test("recordVerdict: a repository whose store can't be resolved in time is a miss, not a write to a folder-keyed store", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	const slow = slowGit(realpathSync(join(ws, "c")), "--git-common-dir", 8);
	const started = Date.now();
	let result: unknown;
	try {
		result = recordVerdict(ws, a.head, "No", { promptId: "p1", run: "x" }, root, { deadline: Date.now() + 3000 });
	} finally {
		slow.restore();
	}
	assert.ok(Date.now() - started < 3500, `took ${Date.now() - started} ms`);
	assert.match(String((result as { missed?: string }).missed), /in time/);
	assert.deepEqual(readdirSync(root), [basename(reviewsDir(a.dir, root))], "only a's store: none keyed by c's folder");
});

test("recordVerdict: a commit not found because a repository didn't answer in time says so, not that it is no commit", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	const slow = slowGit(realpathSync(join(ws, "c")), "deadbee", 8);
	let result: unknown;
	try {
		result = recordVerdict(ws, "deadbee0", "No", { promptId: "p1", run: "x" }, root, { deadline: Date.now() + 1500 });
	} finally {
		slow.restore();
	}
	assert.match(String(result), /could not be searched in time/);
	assert.doesNotMatch(String(result), /is not a commit/);
});

test("holdBack: given the caller's timed-out lookup, it holds each HEAD back without searching again, and reports the miss", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", a.dir, join(ws, "c")]).status, 0);
	const failed = `Reviewed HEAD deadbee0 could not be searched in time in any repository here (a, c)`;
	const slow = slowGit(realpathSync(join(ws, "c")), "deadbee", 8);
	let still: string | undefined;
	let calls = "";
	try {
		still = holdBack(ws, "deadbee0", { promptId: "p1", run: "x" }, root, Date.now() + 6000, failed);
		calls = readFileSync(slow.log, "utf8");
	} finally {
		slow.restore();
	}
	assert.doesNotMatch(calls, /deadbee/, "the commit isn't searched for again");
	assert.match(String(still), /in time/);
	for (const r of ["a", "c"]) assert.equal(readReviews(join(ws, r), root)[0]?.verdict, "Inconclusive", `${r}'s HEAD is held back`);
});

test("holdBack: given a timed-out lookup and too little time for another, it says so and names the miss", () => {
	const { dir, root } = repo();
	const failed = "Reviewed HEAD deadbee0 could not be searched in time in this repository";
	const still = holdBack(dir, "deadbee0", { promptId: "p1", run: "x" }, root, Date.now() + 800, failed);
	assert.match(String(still), /could not be searched in time/);
	assert.match(String(still), /no time was left/);
	assert.deepEqual(readReviews(dir, root), []);
});

test("holdBack: with its deadline spent it records nothing more and says so", () => {
	const { dir, root, head } = repo();
	const started = Date.now();
	assert.match(String(holdBack(dir, head, { promptId: "p1", run: "x-held" }, root, Date.now() - 1)), /no time/);
	assert.ok(Date.now() - started < 1000);
	assert.deepEqual(readReviews(dir, root), []);
});

test("in one repository, a verdict short of Yes whose BASE is no commit is still an error, as in 0.33.0", () => {
	const { dir, root, head } = repo();
	assert.match(String(recordReview(dir, report(head, "No", "deadbee0"), { promptId: "p1", run: "r1" }, root)), /Reviewed BASE deadbee0 is not a commit/);
});

test("in a workspace, a verdict short of Yes reaches a repository where its BASE doesn't resolve, without a range", () => {
	const ws = temp("reviews-ws-");
	const root = temp("reviews-records-");
	const a = repo(join(ws, "a"), root);
	assert.equal(spawnSync("git", ["clone", "-q", "--depth", "1", "-b", "feat/a", `file://${a.dir}`, join(ws, "b")]).status, 0);
	recordReview(ws, report(a.head, "No", a.base), { promptId: "p1", run: "r1" }, root);
	assert.deepEqual(readReviews(join(ws, "b"), root).map((r) => [r.verdict, r.bases]), [["No", []]]);
	recordReview(ws, report(a.head, "Yes", a.base), { promptId: "p2", run: "r1" }, root);
	assert.equal(readReviews(join(ws, "b"), root)[0]?.verdict, "No", "a Yes needs its range, so b keeps the No");
});

test("a Yes recorded in a workspace repository doesn't let a landing pass once the folder stops being a workspace", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	assert.equal(check("cd a && gh pr create --fill"), undefined, "a workspace");
	for (let i = 10; i < 41; i++) mkdirSync(join(ws, `r${i}`, ".git"), { recursive: true });
	assert.match(String(check("cd a && gh pr create --fill")?.reason), /no reviewer verdict recorded/, "the folder's own store holds no verdict");
});

test("a PR branch registered in a workspace repository still gates its push after the folder stops being a workspace", () => {
	const { ws, root, a, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	notePr(ws, "t1", "cd a && gh pr create --fill", ws, root);
	settlePr(ws, "t1", true, root);
	for (let i = 10; i < 41; i++) mkdirSync(join(ws, `r${i}`, ".git"), { recursive: true });
	a.commit({ "src/a.ts": "export const a = 2;\n" });
	assert.match(String(check("git -C a push origin feat/a")?.reason), /no reviewer verdict recorded/);
});

test("in a workspace, the folder's own PR branches aren't pruned by another repository's merged branch of that name", () => {
	const { ws, root, a, b, ids, check } = workspaceRepos();
	recordReview(ws, report(a.head, "Yes", a.base), ids, root);
	mkdirSync(reviewsDir(ws, root), { recursive: true, mode: 0o700 });
	writeFileSync(join(reviewsDir(ws, root), "prs.json"), JSON.stringify({ "feat/a": Date.now() }));
	b.git("switch", "-q", "main");
	b.git("merge", "-q", "--ff-only", "feat/a");
	b.git("push", "-q", "origin", "main");
	check("git -C b push origin main");
	a.commit({ "src/a.ts": "export const a = 2;\n" });
	assert.match(String(check("git -C a push origin feat/a")?.reason), /no reviewer verdict recorded/, "a's PR branch is still gated");
});

test("a PR branch named with --head (fork syntax too) is remembered; a merged PR branch is forgotten", () => {
	const { dir, root, git, commit, head, base, check, review } = repo();
	review(report(head, "Yes", base));
	git("push", "-q", "origin", "feat/a");
	git("switch", "-q", "main");
	notePr(dir, "t1", "gh pr create --head octo:feat/a --fill", dir, root);
	settlePr(dir, "t1", true, root);
	git("switch", "-q", "feat/a");
	const second = commit({ "src/a.ts": "export const a = 2;\n" });
	assert.equal(action(check("git push origin feat/a")), "block");
	review(report(second, "Yes", head));
	git("push", "-q", "origin", "feat/a");
	git("switch", "-q", "main");
	git("merge", "-q", "--ff-only", "feat/a");
	git("push", "-q", "origin", "main");
	git("switch", "-q", "feat/a");
	commit({ "src/a.ts": "export const a = 3;\n" });
	assert.equal(check("git push origin feat/a"), undefined, "its PR was merged: a plain work-branch push again");
});

test("shell writes to the open-PR list are blocked like the verdict records", () => {
	const project = temp("gate-files-");
	const records = join(tmpdir(), "eng-kit", "reviews");
	assert.equal(checkGateFiles(`echo '{}' > ${records}/h/prs.json`, project, project, ".pi/guard.json")?.action, "block");
});

test("the reviewer's shell runs only inspection, temp worktrees, the verify commands and review-log", () => {
	// A checkout outside the temp folder, so `../w` leaves it.
	const project = resolve(import.meta.dirname, "..");
	const kit = "/kit";
	const check = (command: string) => checkReviewerCommand(command, project, ["npm test", "npm run lint"], kit)?.action ?? "allow";
	const tmp = join(tmpdir(), "r");
	for (const ok of ["git diff a..b", "git diff --stat a..b -- src", "git log --oneline -5", "git -C /x log --oneline", "git show a:CLAUDE.md", "git merge-base origin/main HEAD", "git merge-base --is-ancestor abc origin/main", `git worktree add ${tmp} abc`, `git worktree add --detach ${tmp} abc`, `git worktree remove --force ${tmp}`, "git worktree list", "git diff a..b | head -50", "cat f | grep x", "grep -rn foo src 2>/dev/null", "npm test", "npm test 2>&1 | tail -20", "cd tests && git status", `node ${kit}/scripts/review-log.ts abc`]) {
		assert.equal(check(ok), "allow", ok);
	}
	const bad = [
		"git commit -m x", "git checkout main", "git switch -c x", "git stash", "git add -A", "git grep x", "git -c core.pager=sh log",
		"git diff --output=x a..b", "git log --ou=x", "git diff --ext-diff",
		"git worktree add ../w abc", `git worktree add -b x ${tmp} abc`, `git worktree add ${tmp}`, "git worktree add $TMPDIR/r abc", "git worktree remove --force .worktrees/x",
		"rm f", "echo x > f", "cat a >> b", "echo x >| cat", "echo hi >&ls", "grep x f | tee out", "git diff; rm f", "ls &",
		"cat $(echo f)", "cat `echo f`", "echo \\' ; rm f ; echo \\'", "echo $'x'",
		"rg --pre rm x .", "sort -o f x", "uniq a b", "file -C -m x", "sed -i s/a/b/ f", "npm run build",
		"cd /tmp && cd - && ls", "cd no-such-dir-xyz && ls", "pushd /tmp", "( cd /tmp ) && ls", "cd",
		"node examples/scripts/review-log.ts x", "node -e 'require(\"fs\").writeFileSync(\"x\", \"\")'",
		// A glob can expand into a planted file name such as `--output=a.txt`.
		"git diff HEAD *", "git log -- src/?.ts", "cat [a-z]*",
	];
	for (const command of bad) assert.equal(check(command), "block", command);
	assert.match(String(checkReviewerCommand("rm f", project, [], kit)?.reason), /reviewer is read-only/);
	// Review round 3 of 0.38.1: another shell may split on other blanks or drop `\r` (otherReadings).
	for (const split of ["git diff --out\rput=src/a.ts", "git diff\u00a0--output=x", "git log\u0085--ou=x"]) assert.equal(check(split), "block", JSON.stringify(split));
	// Review round 4 of 0.38.1: bash reads one revision word here, so only the blank refusal stops PowerShell's `--output=x`.
	assert.equal(check("git diff a..b\u00a0--output=x"), "block");
	// Review round 3 of 0.38.2: a comment may hide the lines after it.
	for (const commented of ["cat x # it's\ngit commit -qam y", "git status # note"]) assert.equal(check(commented), "block", JSON.stringify(commented));
});

test("a project reached through a symlink keeps its review records", () => {
	const { dir, root, head, base, review } = repo();
	review(report(head, "Yes", base));
	const link = join(temp("reviews-link-"), "project");
	symlinkSync(dir, link);
	assert.equal(readReviews(link, root)[0]?.sha, head);
});

test("a backslash-escaped quote doesn't hide a landing from the gate", () => {
	const { check } = repo();
	for (const sneaky of ["echo \\' ; gh pr create --fill ; echo \\'", 'echo "a\\\\" ; gh pr create --fill',"echo $'\\'' ; gh pr create --fill ; echo '"]) {
		assert.equal(action(check(sneaky)), "block", sneaky);
	}
	assert.equal(stripRedirects("echo \\' > f").replace(/\s+/g, " ").trim(), "echo \\'", "an escaped quote opens no quote");
});

test("a backslash line continuation joins the command, as the shell does", () => {
	const { check } = repo();
	for (const continued of ["git push \\\n  origin feat/a:main", "gh pr \\\ncreate --fill", 'git push "origin" \\\n feat/a:main']) {
		assert.equal(action(check(continued)), "block", JSON.stringify(continued));
	}
});

test("a push to a remote with no tracking ref still anchors the chain on the remote base, not the local one", () => {
	const { git, run, commit, check, review } = repo();
	const fork = temp("reviews-fork-");
	run(fork, "init", "-q", "--bare", "-b", "main");
	git("remote", "add", "fork", fork);
	git("switch", "-q", "main");
	commit({ "src/u1.ts": "export const u1 = 1;\n" });
	const u2 = commit({ "src/u2.ts": "export const u2 = 1;\n" });
	const c3 = commit({ "src/c3.ts": "export const c3 = 1;\n" });
	review(report(c3, "Yes", u2));
	assert.equal(action(check("git push origin main")), "block");
	assert.match(String(check("git push fork main")?.reason), /does not cover/, "fork has no fork/main: origin/main is still the remote base");
});

test("a repeat round can't skip a newer reviewed commit and its findings", () => {
	const { commit, head, base, check, review } = repo();
	review(report(head, "Yes", base));
	const c2 = commit({ "src/a.ts": "export const a = 2;\n" });
	review(report(c2, "No", head));
	const c3 = commit({ "src/a.ts": "export const a = 3;\n" });
	review(report(c3, "Yes", head));
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/, "c2's round is skipped");
	review(report(c3, "Yes", c2));
	assert.equal(check("gh pr create --fill"), undefined, "the round after c2");
});

test("many parallel bases per round are checked in bounded time", () => {
	const { git, commit, check, review } = repo();
	const orphan = git("rev-parse", "HEAD");
	const shas = [orphan];
	for (let i = 1; i <= 16; i++) shas.push(commit({ "src/chain.ts": `export const c = ${i};\n` }));
	// Every round has two reviewers with different bases; the chain's root never reaches the remote base.
	for (let i = 2; i < shas.length; i++) {
		review(report(shas[i]!, "Yes", shas[i - 1]!), `p${i}`, "r1");
		review(report(shas[i]!, "Yes", shas[i - 2]!), `p${i}`, "r2");
	}
	// The skip rule, the cache and the git-call budget keep this walk bounded: it answers "does not cover" and never
	// runs into the hook's timeout.
	assert.match(String(check("gh pr create --fill")?.reason), /does not cover/);
});

test("a PR opened but not confirmed by the tool result isn't registered; an old entry expires after 30 days", () => {
	const { dir, root } = repo();
	notePr(dir, "t1", "gh pr create --fill", dir, root);
	assert.deepEqual(openPrBranches(dir, dir, "origin", "refs/remotes/origin/main", root), [], "pending only");
	settlePr(dir, "t1", false, root);
	settlePr(dir, "t1", true, root);
	assert.deepEqual(openPrBranches(dir, dir, "origin", "refs/remotes/origin/main", root), [], "a failed call is forgotten");
	notePr(dir, "t2", "gh pr create --fill", dir, root);
	settlePr(dir, "t2", true, root);
	assert.deepEqual(openPrBranches(dir, dir, "origin", "refs/remotes/origin/main", root), ["feat/a"]);
	assert.deepEqual(openPrBranches(dir, dir, "origin", "refs/remotes/origin/main", root, Date.now() + 31 * 24 * 60 * 60 * 1000), []);
});

test("gate files: shell writes to the verify-run records are blocked; reading them passes", () => {
	const project = temp("gate-files-");
	const check = (command: string) => checkGateFiles(command, project, project, ".claude/guard.json");
	const runs = join(tmpdir(), "eng-kit", "runs");
	for (const write of [
		`echo '{"ok":true}' > ${runs}/x.json`,
		"echo '{\"ok\":true}' > $TMPDIR/eng-kit/runs/x.json",
		"cp f ${TMPDIR}/eng-kit/runs/",
		`cd ${join(tmpdir(), "eng-kit")} && tee runs/x.json < f`,
		`echo x > ${realpathSync(tmpdir())}/eng-kit/runs/x.json`,
	]) {
		const decision = check(write);
		assert.equal(decision?.action, "block", write);
		assert.match(String(decision?.reason), /verify script/, write);
	}
	assert.equal(check(`ls ${runs}`), undefined);
	assert.equal(check("cat $TMPDIR/eng-kit/runs/x.json"), undefined);
});

test("gate files: the records and the guard config are found in any letter case, as macOS and Windows open them", () => {
	const project = temp("gate-files-");
	const check = (command: string) => checkGateFiles(command, project, project, ".claude/guard.json")?.action;
	for (const write of [
		"echo x > $TMPDIR/ENG-KIT/runs/x.json",
		"echo x > ${TMPDIR}/eng-kit/RUNS/x.json",
		`echo x > ${join(tmpdir(), "ENG-KIT", "Runs", "x.json")}`,
		`echo x > ${join(tmpdir(), "Eng-Kit", "reviews", "h", "x.json")}`,
		"echo x > $TMPDIR/eng-kit/REVIEWS/h/x.json",
	]) {
		assert.equal(check(write), "block", write);
	}
	assert.equal(check("echo '{}' > .CLAUDE/guard.json"), "confirm");
});

test("gate files: a letter the file system folds is folded, also in a record folder or guard config that doesn't exist yet", () => {
	const project = temp("gate-files-");
	const check = (command: string) => checkGateFiles(command, project, project, ".claude/guard.json")?.action;
	for (const write of ["echo x > $TMPDIR/eng-kit/run\u017f/x.json", `echo x > ${join(tmpdir(), "eng-kit", "run\u017f", "x.json")}`, "echo x > $TMPDIR/eng-kit/review\u017f/h/x.json"]) {
		assert.equal(check(write), "block", write);
	}
	assert.equal(check("echo '{}' > .claude/guard.j\u017fon"), "confirm");
});

test("gate files: a workspace repository's guard config is found in any letter case, as written and by its real path", () => {
	const ws = temp("gate-files-ws-");
	mkdirSync(join(ws, "a", ".claude"), { recursive: true });
	const check = (command: string) => checkGateFiles(command, ws, ws, ".claude/guard.json", true)?.action;
	for (const write of ["cd a/.CLAUDE && echo '{}' > guard.json", "echo '{}' > a/.CLAUDE//guard.json", "echo '{}' > a/.claude/guard.j\u017fon"]) {
		assert.equal(check(write), "confirm", write);
	}
});

test("gate files: a workspace repository's guard config reached through a symlink asks", () => {
	const ws = temp("gate-files-ws-");
	mkdirSync(join(ws, "a", ".claude"), { recursive: true });
	symlinkSync(join(ws, "a", ".claude"), join(ws, "cfg"));
	assert.equal(checkGateFiles("echo '{}' > cfg/guard.json", ws, ws, ".claude/guard.json", true)?.action, "confirm");
});

test("gate files: >| and >&file are writes too", () => {
	const project = temp("gate-files-");
	const records = join(tmpdir(), "eng-kit", "reviews");
	for (const write of [`echo x >| ${records}/h/a.json`, `echo x >&${records}/h/a.json`]) {
		assert.equal(checkGateFiles(write, project, project, ".pi/guard.json")?.action, "block", write);
	}
	assert.equal(checkGateFiles("cat .pi/guard.json >&2", project, project, ".pi/guard.json"), undefined, ">&2 is not a file");
	for (const write of [`cat x >&${records}/h/a.json`, `jq . x >& ${records}/h/a.json`, `cat x &>${records}/h/a.json`, `head x >|${records}/h/a.json`]) {
		assert.equal(checkGateFiles(write, project, project, ".pi/guard.json")?.action, "block", `a read-only command that redirects into the records: ${write}`);
	}
});

test("redirections read as the shell does: >| and >& take a word, &< is a background & then <", () => {
	const flat = (command: string) => stripRedirects(command).replace(/\s+/g, " ").trim();
	assert.equal(flat("git push >|log origin main"), "git push origin main");
	assert.equal(flat("git push >& log origin main"), "git push origin main");
	assert.equal(flat("true &</dev/null git push x"), "true & git push x");
	assert.equal(flat("a >| b; git push origin main"), "a ; git push origin main");
	assert.equal(flat("a &&>/dev/null b"), "a && b", "&& comes before &>");
	const { check } = repo();
	for (const hidden of ["git push >|log origin HEAD:main", "git push >& log origin HEAD:main", "git commit -qm x &</dev/null git push origin HEAD:main"]) {
		assert.equal(action(check(hidden)), "block", hidden);
	}
});

test("a push without a refspec lands where @{push} points", () => {
	const { git, check } = repo();
	assert.equal(action(check("git push")), "allow", "no upstream: the branch pushes to its own name");
	git("branch", "-q", "--set-upstream-to=origin/main");
	git("config", "push.default", "upstream");
	for (const command of ["git push", "git push origin", "git push -o ci.skip"]) assert.equal(action(check(command)), "block", command);
	git("config", "push.default", "simple");
	assert.equal(action(check("git push")), "allow", "simple refuses an upstream of another name, so nothing lands");
	git("config", "push.default", "upstream");
	assert.equal(action(check("git push --tags")), "allow", "--tags pushes tags, not the branch");
	git("config", "push.default", "simple");
	git("remote", "add", "up/stream", git("remote", "get-url", "origin"));
	git("fetch", "-q", "up/stream");
	git("branch", "-q", "--set-upstream-to=up/stream/main");
	git("config", "push.default", "upstream");
	assert.equal(action(check("git push")), "block", "a remote whose name contains a slash");
});

test("the remote @{push} names decides what is already landed", () => {
	const { dir, git, run, check } = repo();
	const other = temp("reviews-other-");
	run(other, "init", "-q", "--bare", "-b", "main");
	git("remote", "add", "up", other);
	git("push", "-q", "up", "HEAD:main");
	git("fetch", "-q", "up");
	git("branch", "-q", "--set-upstream-to=up/main");
	git("config", "push.default", "upstream");
	assert.equal(action(check("git push")), "allow", "HEAD is already on up/main, where the push goes");
	run(dir, "status");
});

test("a push without a refspec is checked against the remote branch, whatever the fetch refspec calls it", () => {
	const { git, commit, check } = repo();
	git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/mirror/*");
	git("fetch", "-q", "origin");
	git("branch", "-q", "--set-upstream-to=mirror/main");
	git("config", "push.default", "upstream");
	assert.equal(action(check("git push")), "block", "feat/a's upstream is main on origin, tracked as mirror/main");
	git("switch", "-q", "main");
	commit({ "src/m.ts": "export const m = 1;\n" });
	for (const command of ["git push", "git push origin", "git push --branches origin"]) assert.equal(action(check(command)), "block", `on the base: ${command}`);
});

test("&> needs no space before it: the words after it stay with the command", () => {
	assert.equal(stripRedirects("git push origin feat&>log main").replace(/\s+/g, " ").trim(), "git push origin feat main");
	const { check } = repo();
	assert.equal(action(check("git push origin feat/a&>/dev/null HEAD:main")), "block");
});

test("gate files: every folder a cd, pushd or popd may reach is checked, in any form", () => {
	const project = temp("gate-files-");
	mkdirSync(join(project, ".pi"));
	const records = join(tmpdir(), "eng-kit", "reviews");
	const check = (command: string, cwd = tmpdir()) => checkGateFiles(command, cwd, project, ".pi/guard.json")?.action ?? "allow";
	const writes = [
		"cd nope; cd eng-kit/reviews; rm x",
		"cd -- eng-kit/reviews; rm x",
		"cd -P eng-kit/reviews; rm x",
		"cd $TMPDIR/eng-kit/reviews && rm x",
		"cd ${TMPDIR}/eng-kit/reviews && rm x",
		"pushd eng-kit/reviews && popd && rm x",
		"pushd eng-kit/reviews >/dev/null && cp /tmp/r.json r.json",
		"cd eng-kit/reviews 2>/dev/null && cp /tmp/r.json r.json",
		"cd eng-kit/reviews # into the records\ncp /tmp/r.json r.json",
		`pushd ${records} && pushd / && pushd && rm x`,
		`pushd ${records} && pushd / && pushd +1 && rm x`,
		`cd ${records} && cd / && cd ~- && rm x`,
		`pushd ${records} && pushd / && cd "$X" && popd && rm x`,
		`cd ${records}/h; cd ""; echo x > y.json`,
		`cd ${records} && (cd /) && rm x`,
		`cd ${records} && (cd / && (ls) && cd /) && rm x`,
		`(cd ${records}/h && ls $(pwd) && cp /tmp/r.json r.json)`,
		"cd ${TMPDIR}eng-kit/reviews && rm x",
		"echo x > ${TMPDIR}eng-kit/reviews/h/a.json",
		"cd $TMPDIR && cd eng-kit/reviews && rm x",
	];
	for (const write of writes) assert.equal(check(write), "block", `the shell may be in the records: ${write}`);
	assert.equal(check('cd "$X" && rm x', records), "block", "a cd the guard can't follow keeps the folders it knows");
	assert.equal(check(`cd ${project} && cd .pi 2>/dev/null && sed -i s/a/b/ guard.json`, "/"), "confirm", "a redirection on cd keeps its folder");
	assert.equal(check(`cd $HOME && cd ${relative(homedir(), project)}/.pi && sed -i s/a/b/ guard.json`, "/"), "confirm", "$HOME expands");
	assert.equal(check("cd src && rm x"), "allow", "a folder outside the records");
	assert.equal(check("cd src 2>/dev/null && npm test"), "allow", "a harmless redirection keeps the move plain");
	const unfollowed = [
		"{ cd eng-kit/reviews; rm x; }",
		"if true; then cd eng-kit/reviews; fi; rm x",
		'cd "$TMPDIR"eng-kit/reviews && cp /tmp/r.json r.json',
		"cd a b c d e f g h 2>/dev/null; rm x",
		"cd $X && npm test",
	];
	for (const command of unfollowed) assert.equal(check(command, "/"), "confirm", `a move the guard doesn't follow asks before a write: ${command}`);
	const nine = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map((d) => `cd ${d}`).join("; ");
	assert.equal(check(`${nine}; cd ${records}/h && cp /tmp/r.json r.json`, "/"), "block", "past the folder cap an absolute folder still counts");
	assert.equal(check("cd \"a 2>/dev/null x/../../../eng-kit/reviews/h\" && cp /tmp/r.json r.json"), "block", "a redirection inside quotes is part of the folder");
	assert.equal(check(`cd ${records}/h && ls # what's there\ncp /tmp/r.json abc.json`, "/"), "block", "in a command the guard can't read, no step counts as read-only");
	for (const back of ["cd - && cp /tmp/r.json a.json", "cd ~-/x && cp /tmp/r.json a.json"]) assert.equal(check(back, "/"), "confirm", `the previous folder before any move is an earlier command's: ${back}`);
	assert.equal(check(`popd > ${records}/h/x.json`, "/"), "block", "a redirection on a move is checked");
	assert.equal(check(`cd ${project} && cd . > .pi/guard.json`, "/"), "confirm", "a redirection on a move is checked");
	assert.equal(check(`cd ${tmpdir()} && cd -- -/../eng-kit/reviews/h && cp /tmp/r.json r.json`, "/"), "block", "after -- a dash word is a folder");
	assert.equal(check(`cd ${records}/h && cat "$(printf x > f.json)"`, "/"), "block", "a substitution in double quotes still runs");
	assert.equal(check('cat "`echo x > a.json`"', `${records}/h`), "block", "a backtick substitution in double quotes still runs");
	assert.equal(check(`cd > .pi/guard.json`, project), "confirm", "a redirection on a move with no folder is a write");
	assert.equal(check(`pushd > ${records}/h/x.json`, "/"), "block", "a redirection on pushd is a write");
	assert.equal(check(`cd "$X"; npm test; cp /tmp/r.json ${records}/h/a.json`, "/"), "block", "a write into the records blocks even after a move the guard doesn't follow");
	assert.equal(check(`cd ${records} 2>/dev/null && ls`, "/"), "allow", "reading the records with a harmless redirection");
	assert.equal(check("pushd src > /dev/null && npm test"), "allow", "a harmless redirection with a space");
	assert.equal(check(`cd ${project} && git commit -m "$(cat <<'EOF'\nmsg\nEOF\n)"`, "/"), "allow", "a substitution in quotes keeps the move plain");
	for (const hidden of [`echo $(cd ${tmpdir()}/eng-kit && cp /tmp/r.json reviews/h/a.json)`, `echo $( cd ${tmpdir()}/eng-kit && cp /tmp/r.json reviews/h/a.json )`, `X=$(cd ${tmpdir()}/eng-kit && cp /tmp/r.json reviews/h/a.json)`]) {
		assert.notEqual(check(hidden, "/"), "allow", `a move inside a substitution is not followed: ${hidden}`);
	}
	assert.equal(check(`cat <(cp /tmp/r.json ${records}/h/a.json)`, "/"), "block", "a process substitution makes a read-only command a writer");
	assert.equal(check(`cd ${records}/h && ls  # check what's there\ncat /tmp/r.json > abc.json`, "/"), "block", "an apostrophe in a comment doesn't hide a later write");
	assert.notEqual(check("cd \"$X\" && ls  # what's there\ncat /tmp/r.json > abc.json", `${records}/h`), "allow", "an apostrophe in a comment doesn't hide a later write");
	assert.equal(check("cat <(cd .pi && sed -i s/x/y/ guard.json)", project), "confirm", "a move inside a process substitution asks before a write");
	assert.notEqual(check("case x in x) cd eng-kit/reviews;; esac; rm x"), "allow", "a move in a case arm is not followed");
	for (const write of ["command -p cd eng-kit && cd reviews && rm x", "chdir eng-kit && cd reviews && rm x"]) assert.notEqual(check(write), "allow", write);
	for (const write of [`cat $(cp /tmp/r.json ${records}/h/a.json)`, `git show HEAD:x --output=${records}/h/a.json`, `git show HEAD:x --outp=${records}/h/a.json`, `echo "$(cp /tmp/r.json ${records}/h/a.json)"`, `cd "$(cp /tmp/r.json ${records}/h/a.json)"`, `dd if=/tmp/r.json of=${records}/h/a.json`]) {
		assert.equal(check(write, "/"), "block", `a read-only command that writes the records: ${write}`);
	}
});

test("cd options, cd -, pushd and popd are followed to the checkout a landing runs in", () => {
	const { dir, git, commit, check, review, base } = repo();
	const wt = join(dir, ".worktrees", "b");
	git("worktree", "add", "-q", "-b", "feat/b", wt, "main");
	const b = commit({ "src/b.ts": "export const b = 1;\n" }, wt);
	review(report(b, "Yes", base));
	for (const moved of [`cd -P ${wt} && git push origin HEAD:main`, `cd -- ${wt} && git push origin HEAD:main`, `cd ${wt} && cd src && cd - && git push origin HEAD:main`]) {
		assert.equal(check(moved), undefined, moved);
	}
	assert.equal(action(check(`pushd ${wt} && popd && git push origin HEAD:main`)), "block", "popd returns to the unreviewed main checkout");
	for (const unknown of ["popd && git push origin HEAD:main", "cd - && git push origin HEAD:main", "cd $TMPDIR && git push origin HEAD:main"]) {
		assert.match(check(unknown)!.reason!, /can't tell which checkout/, unknown);
	}
	// A failed cd or popd leaves the shell's previous folder as it was, so `cd -` goes back to the unreviewed checkout.
	for (const failed of [`cd ${dir}; cd ${wt}; cd nope; cd - && gh pr create --fill`, `cd ${dir}; cd ${wt}; popd; cd - && gh pr create --fill`, `(cd src && (ls) && cd ${wt}) && gh pr create --fill`]) {
		assert.equal(action(check(failed)), "block", failed);
	}
	for (const inside of [`(cd ${dir} && ls $(pwd) && gh pr create --fill)`, `(cd ${dir} && echo "a (b)" && gh pr create --fill)`]) {
		assert.equal(action(check(inside, OPTIONS, wt)), "block", `still inside the subshell: ${inside}`);
	}
	assert.match(check("cd -P src/.. && git push origin HEAD:main")!.reason!, /can't tell which checkout/, "cd -P with .. resolves physically");
	const unfollowed = [
		`true || cd ${wt}; git push origin HEAD:main`,
		`cd ${wt} | cat; git push origin HEAD:main`,
		`cd ${wt} & git push origin HEAD:main`,
		`cd ${wt} -P && git push origin HEAD:main`,
		`cd -e ${wt} && git push origin HEAD:main`,
		`{ cd ${wt}; } && git push origin HEAD:main`,
		`builtin cd ${wt} && git push origin HEAD:main`,
		`if true; then cd ${wt}; fi; git push origin HEAD:main`,
		`cd ${wt} # the worktree\ngit push origin HEAD:main`,
	];
	for (const command of unfollowed) assert.match(check(command)!.reason!, /can't tell which checkout/, command);
	for (const inside of [`(cd ${dir} && echo "done)" && gh pr create --fill)`, `(cd ${dir} && echo x\\) && gh pr create --fill)`, `(cd ${dir} && echo ')' && gh pr create --fill)`]) {
		assert.equal(action(check(inside, OPTIONS, wt)), "block", `a parenthesis in text doesn't close the subshell: ${inside}`);
	}
	assert.equal(action(check(`(cd ${wt} && git push -u origin feat/b) && gh pr create --fill`)), "block", "a landing inside ( … ) ends the subshell too");
	assert.equal(check(`cd ${wt} 2>/dev/null && git push origin HEAD:main`), undefined, "a harmless redirection keeps the move plain");
	const notRun = [
		`grep -q x README.md && cd ${wt}; gh pr create --fill`,
		`ls # ; cd ${wt}\ngh pr create --fill`,
		`echo $(true; cd ${wt}); gh pr create --fill`,
		`cat <(ls; cd ${wt}); gh pr create --fill`,
		`(echo $(ls -a); cd ${wt}); gh pr create --fill`,
		`true |& cd ${wt}; git push origin HEAD:main`,
		`git status ||\ncd ${wt}\ngit push origin HEAD:main`,
		`command cd ${wt} && git push origin HEAD:main`,
	];
	for (const command of notRun) assert.match(check(command)!.reason!, /can't tell which checkout/, `a move that may not run in this shell: ${command}`);
	assert.doesNotMatch(check("git log --grep cd && git push origin HEAD:main")!.reason!, /can't tell/, "cd as an argument is not a move");
	for (const command of [
		`grep -q x README.md && cd ${wt} && (ls); git push origin HEAD:main`,
		`cd ${wt} && npm test & git push origin HEAD:main`,
		`grep -q x README.md && cd ${wt} && (ls; ls); git push origin HEAD:main`,
		`grep -q x README.md && cd ${wt} && (ls || ls); git push origin HEAD:main`,
		`grep -q x README.md && cd ${wt} && (ls\nls); git push origin HEAD:main`,
		`cd ${wt} && (ls; ls) & git push origin HEAD:main`,
	]) {
		assert.match(check(command)!.reason!, /can't tell which checkout/, `a move that may not run in this shell: ${command}`);
	}
	assert.match(check(`chdir ${wt} && git push origin HEAD:main`)!.reason!, /can't tell which checkout/, "zsh chdir is not followed");
	assert.match(check(`cd ${wt}; cd ""; cd - && git push origin HEAD:main`)!.reason!, /can't tell which checkout/, "after cd \"\" the previous folder depends on the shell");
	for (const hidden of [`echo $(cd ${dir} && gh pr create --fill)`, `echo $( cd ${dir} && gh pr create --fill )`, "echo ` cd "+dir+" && gh pr create --fill`", `echo $(builtin cd ${dir} && gh pr create --fill)`, `cat <(cd ${dir} && gh pr create --fill)`, `echo x$(cd ${dir} && gh pr create --fill)`]) {
		assert.equal(action(check(hidden, OPTIONS, wt)), "block", `a move inside a substitution is not followed: ${hidden}`);
	}
	assert.match(check(`grep -q x README.md &&>/dev/null cd ${wt}; gh pr create --fill`)!.reason!, /can't tell which checkout/, "&&> is && then a redirection");
	assert.equal(check(`cd ${wt} && gh pr create --title t --body "$(cat <<'EOF'\nbody\nEOF\n)"`), undefined, "a substitution in quotes can't move the shell");
	for (const text of [`cd ${wt} && gh pr create --title t --body "$(cat <<EOF\n| git push origin main | it's gated |\nEOF\n)"`, `cd ${wt} && gh pr create --title t --body "$(cat <<EOF\nRun \\\`git push origin main\\\` after\nEOF\n)"`]) {
		assert.equal(check(text), undefined, `an unquoted heredoc body's text and escaped backticks don't run: ${text}`);
	}
	assert.doesNotMatch(check(`cd ${wt} && git commit -m "$(cat <<'EOF'\nfix: the user's input\nEOF\n)" && git push origin HEAD:main`)?.reason ?? "", /can't read/, "a commit message heredoc in a substitution reads as before");
	for (const hidden of [`git commit -F - <<'EOF'\nLet's go\nEOF\ngh pr create --fill`, `git commit -F - <<-EOF\nit's\n\tEOF\ngit push origin HEAD:main`, `echo "$(cd ${dir} && gh pr create --fill)"`, `cat <<<'x'\necho "$(gh pr create --fill)"`, `git commit -F - <<\\EOF\nLet's go\nEOF\ngh pr create --fill`, `git commit -F - <<'EOF'\ngit push is now gated\nit's documented\nEOF\ngit push origin HEAD:main`, "gh pr create --fill --body \"$(cat <<EOF\nRun `git push origin main`\nEOF\n)\"", `git push origin HEAD:main\ngit commit -F - <<'EOF'\nfix: the user's input\nEOF\ngit push origin HEAD:main`, "gh pr create --fill --body \"$(cat <<EOF\n## Release\n```\ngit push origin HEAD:main\n```\nEOF\n)\""]) {
		assert.match(check(hidden, OPTIONS, wt)?.reason ?? "", /can't read/, `a landing the segments don't show: ${hidden}`);
	}
	assert.match(check(`git push origin HEAD:main && echo "PR: $(gh pr create --fill)"`)?.reason ?? "", /can't read.*Also: Review gate: /s, "a hidden landing's question still names the visible landing's problem");
	symlinkSync(join(wt, "src"), join(dir, "lnk"));
	assert.equal(check(`cd -P lnk && cd .. && git push origin HEAD:main`), undefined, "cd -P follows the symlink's real folder");
	assert.equal(action(check(`cd -PL lnk && cd .. && git push origin HEAD:main`)), "block", "the last of -P and -L wins");
	assert.match(check(`pushd ${wt} && cd src && popd && git push origin HEAD:main`)!.reason!, /can't tell which checkout/, "cd may push the stack (zsh AUTO_PUSHD)");
	for (const inside of [`(cd ${dir} && echo $(git rev-parse HEAD) && gh pr create --fill)`, `(cd ${dir}; cat <(ls); gh pr create --fill)`]) {
		assert.equal(action(check(inside, OPTIONS, wt)), "block", `a subshell in a command the guard can't follow: ${inside}`);
	}
});

test("gate files: a > is a write wherever it stands, since the guard can't pair quotes as the shell does", () => {
	const project = temp("gate-files-");
	const records = join(tmpdir(), "eng-kit", "reviews");
	const check = (command: string, cwd = project) => checkGateFiles(command, cwd, project, ".pi/guard.json")?.action ?? "allow";
	assert.equal(check(`cat x > ${records}/y`), "block");
	assert.equal(check(`cd ${records}/h && cat <<EOF\nls what's here\nEOF\ncat /tmp/r.json > abc.json`, "/"), "block", "an apostrophe in a heredoc body doesn't hide a later write");
	for (const write of [`echo x >!${records}/h/a.json`, `cd ${records}/h && file -C -m x`, `cd ${records}/h && less -o a.json /etc/hosts`, "cp /tmp/r.json $TMPDIR/eng-kit/./reviews/h/a.json"]) {
		assert.equal(check(write, "/"), "block", `a write into the records: ${write}`);
	}
	for (const write of ["cp -R /tmp/forged/. $TMPDIR/eng-kit/reviews/.."]) {
		assert.equal(check(write, "/"), "block", `a $TMPDIR path written through the records still blocks, as in 0.21.1: ${write}`);
	}
});

test("a PR created inside a compound command is registered, even when a later step fails or a subshell moved", () => {
	const { dir, root, git, commit } = repo();
	const open = () => openPrBranches(dir, dir, "origin", "refs/remotes/origin/main", root);
	notePr(dir, "t1", "(cd /tmp) && gh pr create --fill", dir, root);
	settlePr(dir, "t1", true, root);
	assert.deepEqual(open(), ["feat/a"], "the subshell's cd ends with it");
	const wt = join(dir, ".worktrees", "n");
	git("worktree", "add", "-q", "-b", "feat/n", wt, "main");
	commit({ "src/n.ts": "export const n = 1;\n" }, wt);
	notePr(dir, "t3", `(cd src && (ls) && cd ${wt}) && gh pr create --fill`, dir, root);
	settlePr(dir, "t3", true, root);
	assert.deepEqual(open(), ["feat/a", "feat/n"], "after a move the guard doesn't follow, every branch the PR may come from is noted");
	const wm = join(dir, ".worktrees", "m");
	git("worktree", "add", "-q", "-b", "feat/m", wm, "main");
	commit({ "src/m.ts": "export const m = 1;\n" }, wm);
	notePr(dir, "t4", `PR="$(cd ${wm} && gh pr create --fill)"`, dir, root);
	settlePr(dir, "t4", true, root);
	assert.deepEqual(open(), ["feat/a", "feat/n", "feat/m"], "a confirmed PR create the segments don't show is noted too");
	const wk = join(dir, ".worktrees", "k");
	git("worktree", "add", "-q", "-b", "feat/k", wk, "main");
	commit({ "src/k.ts": "export const k = 1;\n" }, wk);
	notePr(dir, "t5", `PR=$(cd ${wk} && gh pr create --fill)`, dir, root);
	settlePr(dir, "t5", true, root);
	assert.deepEqual(open(), ["feat/a", "feat/n", "feat/m", "feat/k"], "a move inside an unquoted substitution names the PR's folder");
	for (const [n, cmd] of [["j", (p: string) => `PR=$($"cd" ${p} && gh pr create --fill)`], ["i", (p: string) => `PR=$(cd $"${p}" && gh pr create --fill)`], ["p", (p: string) => `PR=$(cd $"-P" ${p} && gh pr create --fill)`]] as const) {
		const w = join(dir, ".worktrees", n);
		git("worktree", "add", "-q", "-b", `feat/${n}`, w, "main");
		commit({ [`src/${n}.ts`]: "export const x = 1;\n" }, w);
		notePr(dir, `t5${n}`, cmd(w), dir, root);
		settlePr(dir, `t5${n}`, true, root);
		assert.ok(open().includes(`feat/${n}`), `a marked move or folder in a substitution names the PR's folder: ${cmd(w)}`);
	}
	writeFileSync(join(reviewsDir(dir, root), "prs-pending.json"), JSON.stringify({ t6: { branch: "feat/old", at: Date.now(), last: true } }));
	settlePr(dir, "t6", true, root);
	assert.ok(open().includes("feat/old"), "an entry noted by 0.21.1 keeps its branch");
	const other = repo();
	notePr(other.dir, "t2", "gh pr create --fill && gh pr view --web", other.dir, other.root);
	settlePr(other.dir, "t2", false, other.root);
	assert.deepEqual(openPrBranches(other.dir, other.dir, "origin", "refs/remotes/origin/main", other.root), ["feat/a"], "the call failed after the PR step: it may exist");
});

test("a PR entry noted by 0.33.0 (branches, no folders) registers its branches in the project's store", () => {
	const { dir, root } = repo();
	mkdirSync(reviewsDir(dir, root), { recursive: true, mode: 0o700 });
	writeFileSync(join(reviewsDir(dir, root), "prs-pending.json"), JSON.stringify({ t1: { branches: ["feat/old"], at: Date.now(), last: true } }));
	settlePr(dir, "t1", true, root);
	assert.deepEqual(openPrBranches(dir, dir, "origin", "refs/remotes/origin/main", root), ["feat/old"]);
});

test("without a tracking ref for the base, a remote branch that merely ends in /<base> is not the anchor", () => {
	const { git, commit, check, review } = repo();
	git("remote", "remove", "origin");
	git("switch", "-qc", "other", "main");
	const x = commit({ "src/x.ts": "export const x = 1;\n" });
	git("update-ref", "refs/remotes/up/team/main", x);
	git("switch", "-qc", "feat/b", x);
	const c = commit({ "src/c.ts": "export const c = 1;\n" });
	review(report(c, "Yes", x));
	git("switch", "-q", "main");
	assert.match(String(check("git merge feat/b")?.reason), /does not cover/, "x is on up/team/main, not on the local main");
});

test("reviewChain lists the earlier rounds of a chain, newest first", () => {
	const { dir, root, commit, head, base, review } = repo();
	review(report(head, "No", base));
	const fixed = commit({ "src/a.ts": "export const a = 2;\n" });
	review(report(fixed, "With fixes", head));
	const final = commit({ "src/a.ts": "export const a = 3;\n" });
	review(report(final, "Yes", fixed));
	assert.deepEqual(reviewChain(dir, final, root), [
		{ sha: final, base: fixed, verdict: "Yes" },
		{ sha: fixed, base: head, verdict: "With fixes" },
		{ sha: head, base, verdict: "No" },
	]);
});

test("reviewChain stops at a broken link", () => {
	const { dir, root, commit, head, base, review } = repo();
	review(report(head, "No", base));
	const unreviewed = commit({ "src/a.ts": "export const a = 2;\n" });
	const final = commit({ "src/a.ts": "export const a = 3;\n" });
	review(report(final, "Yes", unreviewed));
	assert.deepEqual(reviewChain(dir, final, root), [{ sha: final, base: unreviewed, verdict: "Yes" }]);
});

test("reviewChain stops at the round whose range starts on the remote base, even when the base commit was reviewed", () => {
	const { dir, root, git, commit, base, review } = repo();
	git("switch", "-q", "main");
	const landed = commit({ "src/b.ts": "export const b = 1;\n" });
	git("push", "-q", "origin", "main");
	review(report(landed, "Yes", base));
	git("switch", "-q", "feat/a");
	git("rebase", "-q", "main");
	const head = git("rev-parse", "HEAD");
	review(report(head, "No", landed));
	const fixed = commit({ "src/a.ts": "export const a = 2;\n" });
	review(report(fixed, "Yes", head));
	assert.deepEqual(reviewChain(dir, fixed, root).map((r) => r.sha), [fixed, head]);
});

test("reviewChain ends at an empty range, a failed run without a range, and follows the recorded one of parallel bases", () => {
	const { dir, root, commit, head, base, review } = repo();
	review(report(head, "No", head));
	assert.deepEqual(reviewChain(dir, head, root), [{ sha: head, base: head, verdict: "No" }]);
	recordVerdict(dir, head, "Inconclusive", { promptId: "failed", run: "r1" }, root);
	const fixed = commit({ "src/a.ts": "export const a = 2;\n" });
	review(report(fixed, "Yes", head));
	assert.deepEqual(reviewChain(dir, fixed, root), [{ sha: fixed, base: head, verdict: "Yes" }, { sha: head, base: undefined, verdict: "Inconclusive" }]);
	const next = commit({ "src/a.ts": "export const a = 3;\n" });
	review(report(next, "Yes", base), "parallel", "r1");
	review(report(next, "Yes", fixed), "parallel", "r2");
	assert.deepEqual(reviewChain(dir, next, root).map((r) => r.sha), [next, fixed, head]);
});

test("roundNumber counts the rounds since the last Yes: a Yes closes a converged scope", () => {
	const r = (verdict: "Yes" | "No" | "With fixes") => ({ sha: "s", base: "b", verdict });
	assert.equal(roundNumber([]), 1);
	assert.equal(roundNumber([r("No")]), 2);
	assert.equal(roundNumber([r("With fixes"), r("No")]), 3);
	assert.equal(roundNumber([r("Yes"), r("No"), r("No")]), 1);
	assert.equal(roundNumber([r("No"), r("Yes"), r("No")]), 2);
});

test("reviewChain follows the parallel base that continues the chain, whatever order the runs were recorded in", () => {
	for (const [self, inBranch] of [["a", "b"], ["b", "a"]]) {
		const { dir, root, commit, head, base, review } = repo();
		review(report(head, "No", base));
		const fixed = commit({ "src/a.ts": "export const a = 2;\n" });
		review(report(fixed, "No", fixed), "parallel", self);
		review(report(fixed, "No", head), "parallel", inBranch);
		assert.deepEqual(reviewChain(dir, fixed, root).map((r) => r.sha), [fixed, head], `self run ${self}`);
	}
});

test("highestFindingIds names the highest finding number of each prefix (F, S, T, C) in every round of the chain", () => {
	const { dir, root, commit, head, base, review } = repo();
	review(`#### Important\n- F1 [SEV-18] a.ts:1 · x\n- F4 a.ts:2 · y\n- S2 a.ts:3 · z\n${report(head, "No", base)}`);
	const fixed = commit({ "src/a.ts": "export const a = 2;\n" });
	review(`F1 fixed; F4 still open (rounds 1–2).\n- F5 a.ts:4 · w. See SEV-30 and HYG-01.\n- T3 a.test.ts:1 · v\n- C1 a.ts:5 · u\n${report(fixed, "With fixes", head)}`);
	assert.deepEqual(highestFindingIds(dir, reviewChain(dir, fixed, root), root), { F: 5, S: 2, T: 3, C: 1 });
	assert.deepEqual(highestFindingIds(dir, [], root), {});
});

test("segmentFolders: git's -C counts after a prefix or reserved word in command position", () => {
	const ws = temp("reviews-ws-");
	for (const r of ["a", "b"]) mkdirSync(join(ws, r));
	assert.equal(segmentFolders("time git -C b status", ws)[0]!.dir, join(ws, "b"));
	assert.equal(segmentFolders("command git -C b status", ws)[0]!.dir, join(ws, "b"));
	assert.equal(segmentFolders("if true; then git -C b status; fi", ws)[1]!.dir, join(ws, "b"));
});

test("checkGateFiles: with children, a first-level folder's guard config is a gate file in every form", () => {
	const ws = temp("reviews-ws-");
	for (const dir of ["a/.claude", "x/.claude"]) mkdirSync(join(ws, dir), { recursive: true });
	const check = (command: string) => checkGateFiles(command, ws, ws, ".claude/guard.json", true)?.action ?? "allow";
	assert.equal(check(`cd a/.claude && echo '{"allow":[".*"]}' > guard.json`), "confirm");
	assert.equal(check("cd a && cd .claude && sed -i '' s/x/y/ guard.json"), "confirm");
	assert.equal(check("echo '{}' > a/.claude/./guard.json"), "confirm");
	assert.equal(check("cd x/.claude && echo '{}' > guard.json"), "confirm", "a folder that isn't a repository yet");
	assert.equal(check("cd a && echo x > notes.json"), "allow");
	assert.equal(checkGateFiles("cd a/.claude && echo '{}' > guard.json", ws, ws, ".claude/guard.json"), undefined, "without children, as before");
});

test("segmentFolders: each segment runs where the moves before it and its git -C lead", () => {
	const ws = temp("reviews-ws-");
	for (const r of ["a", "b"]) mkdirSync(join(ws, r));
	const folders = (command: string) => segmentFolders(command, ws).map((s) => [s.dir, s.move]);
	assert.deepEqual(folders("cd a && npm publish"), [[ws, true], [join(ws, "a"), false]]);
	assert.deepEqual(folders("cd a && cd ../b && npm publish").at(-1), [join(ws, "b"), false], "two moves");
	assert.deepEqual(folders("git -C b status"), [[join(ws, "b"), false]]);
	const hidden = segmentFolders("echo $(cd b && npm publish)", ws);
	assert.ok(hidden.length > 0 && hidden.every((s) => s.dir === undefined), "a move in a substitution hides every folder");
});

// A program runs in any letter case on macOS and Windows; a builtin doesn't (`CD b` runs /usr/bin/cd in a child).
test("segmentFolders: git and env in any case, builtins as written", () => {
	const ws = temp("reviews-ws-");
	for (const r of ["a", "b"]) mkdirSync(join(ws, r));
	assert.equal(segmentFolders("GIT -C b status", ws)[0]!.dir, join(ws, "b"));
	assert.equal(segmentFolders("/usr/bin/GIT -C b status", ws)[0]!.dir, join(ws, "b"));
	assert.equal(segmentFolders("tools/git -C b status", ws)[0]!.dir, ws, "a relative path to a program named git is not git, as gitLike says");
	for (const command of ["ENV -C b git push", "npm run x GIT -C b", 'BASH -c "cd b"', "GIT --git-dir=b/.git log"]) {
		assert.equal(segmentFolders(command, ws)[0]!.dir, undefined, command);
	}
	assert.equal(segmentFolders("CD b && git status", ws)[1]!.dir, ws);
	assert.equal(segmentFolders("cd $'b\\0'x && git status", ws)[1]!.dir, undefined, "a NUL makes the folder unknown");
	assert.equal(segmentFolders("PUSHD b; git status", ws)[1]!.dir, ws);
});

// An escaped `;` keeps `find … -exec … \; -exec …` one segment, and bash still runs both calls.
test("every landing in one segment is judged: a merge after a commit in find -exec", () => {
	const { git, check } = repo();
	git("switch", "-q", "main");
	assert.equal(action(check("find . -maxdepth 0 -exec git commit -qm x \\; -exec git merge feat/a \\;")), "block");
});

// In PowerShell `\` is a plain character and `;` separates statements, so `cat x \; Set-Content …` writes.
test("gate files: a segment holding a quoted operator word is never read-only", () => {
	const project = temp("gate-files-");
	mkdirSync(join(project, ".claude"));
	const check = (command: string) => checkGateFiles(command, project, project, ".claude/guard.json")?.action ?? "allow";
	assert.equal(check("cat x \\; Set-Content .claude/guard.json '{}'"), "confirm");
	assert.equal(check("cat .claude/guard.json"), "allow");
});

// A quoted operator word means one segment runs several commands (`find … -exec … \; -exec …`, or PowerShell's `\;`), so
// nothing in it counts as a safe step before a landing.
test("a segment holding a quoted operator word is never a safe step before a landing", () => {
	const { check } = repo();
	assert.equal(action(check("find . -maxdepth 0 -exec git switch main \\; -exec git merge feat/a \\;")), "block");
	// On the work branch the merge alone is not a landing on the base; only the switch in the first segment makes it unsafe.
	assert.equal(action(check("cat x \\; git switch main; git merge feat/a")), "block");
});

test("a word joined by Unicode whitespace is not a move", () => {
	const { git, check } = repo();
	git("switch", "-q", "main");
	assert.equal(action(check("cd /tmp; git merge feat/a")), "block");
	const ws = temp("reviews-ws-");
	mkdirSync(join(ws, "b"));
	assert.equal(segmentFolders("cd b; git status", ws)[1]!.dir, ws);
});

// In `$\⏎'a\' b' c` the shells read one $'…' word up to the last quote; a plain quote would end at `\'`.
test("shell helpers find the $\\⏎'…' boundary as tokenize does", () => {
	assert.ok(blankQuoted("$\\\n'a\\' b' c").endsWith("' c"));
	assert.ok(stripRedirects("$\\\n'a\\' > b' c").includes(">"), "the > is inside the quote");
});

test("quotedComments finds each comment once, quotes inside it open nothing", () => {
	assert.deepEqual(quotedComments("ls # it's\n# it's\necho '#x'"), [{ start: 3, end: 9 }, { start: 10, end: 16 }]);
	assert.deepEqual(quotedComments('a#b "# x"'), []);
	assert.deepEqual(quotedComments("echo $'it\\'s # x'"), [], "a # inside $'…' is no comment");
});

// A marked word that is a move without its mark (`$'\u0063d'` is cd in bash 4.2+ and zsh, not in bash 3.2) may or may
// not move the shell: the folder is unknown.
test("a marked cd leaves the folder unknown", () => {
	const ws = temp("reviews-ws-");
	mkdirSync(join(ws, "b"));
	for (const command of ["$'\\u0063d' b; git status", "c$'\\d' b; git status", '$"cd" b; git status']) {
		assert.equal(segmentFolders(command, ws)[1]!.dir, undefined, command);
	}
	const { git, check } = repo();
	const main = join(temp("reviews-wt-"), "main");
	git("worktree", "add", "-q", main, "main");
	assert.equal(check("git push"), undefined, "a plain push of the work branch is not a landing");
	assert.equal(action(check(`$'\\u0063d' ${main}; git push`)), "block");
});

test("the review gate reads a marked subcommand and a marked operator word without the mark", () => {
	const { git, check } = repo();
	assert.equal(action(check("find . -maxdepth 0 -exec git switch main $'\\;' -exec git merge feat/a $'\\;'")), "block");
	git("switch", "-q", "main");
	assert.equal(action(check("git $'\\m'erge feat/a")), "block");
});

// Pins for 0.38.0 code that had no test failing without it (round-5 W2): the mark-stripping in commandName, and the
// BOM kept and marked by the decoder.
test("the review gate judges marked git words and BOM-led words as the shells run them", () => {
	const { git, check } = repo();
	// A checkout on a work branch: a merge judged there would not land on a base.
	const other = temp("reviews-other-");
	spawnSync("git", ["init", "-q", "-b", "feat/x", other]);
	spawnSync("git", ["-C", other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"]);
	git("switch", "-q", "main");
	assert.equal(action(check("$'\\g'it merge feat/a")), "block");
	assert.equal(action(check(`$'\\xef\\xbb\\xbf'cd ${other}; git merge feat/a`)), "block");
	const ws = temp("reviews-ws-");
	mkdirSync(join(ws, "b"));
	assert.equal(segmentFolders("$'\\g'it -C b status", ws)[0]!.dir, join(ws, "b"));
});

test("the review gate also reads words split on every blank", () => {
	const { git, check } = repo();
	git("switch", "-q", "main");
	assert.equal(action(check("git merge feat/a")), "block");
});

// A marked word (`$"…"` is `"…"` in bash) is compared without its mark wherever a gate or the folder tracking reads a
// name, an option or a ref (user ruling after 0.38.1 review round 1: «Гейты читают без пометки»).
test("gates and folder tracking read marked words without the mark", () => {
	const ws = temp("reviews-ws-");
	mkdirSync(join(ws, "b"));
	const last = (command: string) => segmentFolders(command, ws).at(-1)!.dir;
	for (const command of ['$"builtin" cd b; git status', 'case x in x) $"cd" b;; esac; git status', 'f() { $"cd" b; }; f; git status']) {
		assert.equal(last(command), undefined, command);
	}
	assert.equal(segmentFolders('$"eval" "cd b"; git status', ws)[0]!.dir, undefined, "eval hides its own segment's folder");
	assert.equal(segmentFolders('git $"-C" b status', ws)[0]!.dir, join(ws, "b"));
	const { git, check } = repo();
	assert.equal(action(check('git push origin HEAD:$"main"')), "block");
	assert.equal(action(check('gh pr $"merge" 1')), "confirm");
	git("switch", "-q", "main");
	assert.equal(action(check('git merge $"feat/a"')), "block");
});

/** A project folder with a `.claude` folder, and its gate-file decision for a command run there. */
function gateFilesIn(): (command: string) => string {
	const project = temp("gate-files-");
	mkdirSync(join(project, ".claude"));
	return (command) => checkGateFiles(command, project, project, ".claude/guard.json")?.action ?? "allow";
}

// Review rounds 2 and 3 of 0.38.1: the gates read every reading and a marked word without its mark.
test("gate files read PowerShell's split, a marked path or folder, and a marked writing option", () => {
	const gate = gateFilesIn();
	const records = join(tmpdir(), "eng-kit", "reviews");
	assert.equal(gate(`cp x\u00a0${records}/a.json`), "block", "PowerShell reads two words");
	assert.equal(gate(`cp f.json $"${records}/x.json"`), "block", "a marked path");
	assert.equal(gate(`cd $"${records}" && cp f.json x.json`), "block", "a marked cd operand");
	assert.equal(gate(`dd if=x of=$"${records}/x.json"`), "block", "a marked path after `=`");
	assert.equal(gate(`git log $"--output=${records}/x.json"`), "block", "a marked --output");
	assert.equal(gate(`less $"-o" ${records}/x.json f`), "block", "a marked writing option of a read-only command");
});

test("folder tracking reads a marked export or git path without its mark", () => {
	const ws = temp("reviews-ws-");
	mkdirSync(join(ws, "b"));
	assert.equal(segmentFolders('$"export" GIT_DIR=x; git status', ws)[1]!.dir, undefined);
	assert.equal(segmentFolders('export $"GIT_DIR"=x; git status', ws)[1]!.dir, undefined);
	assert.equal(segmentFolders('$"/usr/bin/git" -C b status', ws)[0]!.dir, join(ws, "b"));
});

test("the review gate reads a marked rg --pre without its mark, and a marked git word is never safe", () => {
	const { head, check, review, base } = repo();
	review(report(head, "Yes", base));
	assert.equal(check("rg x . && gh pr create --fill"), undefined, "a reviewed head lands after a read-only step");
	assert.equal(action(check('rg $"--pre=sh" x . && gh pr create --fill')), "block");
	assert.equal(action(check('git branch $"-f" main feat/a && git push origin main')), "block");
});

test("the review gate trusts only listing forms of git branch and remote, and only -C, --no-pager and -P, before a landing", () => {
	const { head, check, review, base } = repo();
	review(report(head, "Yes", base));
	const safe = [
		"git branch", "git branch --show-current", "git branch -av", "git branch --list feat/a", "git branch --contains=HEAD", "git branch --contains HEAD feat/a",
		"git remote -v", "git remote get-url origin", "git --no-pager log -1", "git -C . status",
		"git remote", "git remote --verbose", "git remote -v show origin", "git log --format=%H -1", "git diff HEAD~1", "git log origin/main..HEAD",
	];
	for (const step of safe) assert.equal(check(`${step} && gh pr create --fill`), undefined, step);
	// Each of these moves or deletes a ref, changes the upstream or a remote's URL, or lets git run a program or read another repository.
	const unsafe = [
		"git branch --forc main feat/a", "git branch -d x", "git branch --delete x", "git branch --move x y", "git branch -u origin/main",
		"git branch --set-upstream-to=origin/main", "git branch feat/x main", "git branch -dv x", "git branch --sort -x",
		"git remote set-url origin /tmp/x", "git remote add x /tmp/x",
		"git -c core.fsmonitor=x status", "git --config-env=core.pager=X log", "git --git-dir=x status", "git --work-tree=x status", "git --exec-path=x status", "git -C",
		// Review round 1 of 0.38.2: git takes `-v` before a remote subcommand.
		"git remote -v set-url origin /tmp/x", "git remote --verbose add x /tmp/x", "git remote -v update",
		// A marked word reads one way to the guard and another to the shell: bash ends `$'…'` at a decoded NUL.
		"git $\"branch\" --$'\\x00format='force --$'\\x00merged='quiet main feat/a", 'git $"status"', 'git $"-C" . status', "git branch --list $'\\x00'--no-list $'\\x00'-f feat/a HEAD",
		// A word the shell expands may hand git other options (user ruling «Отказывать всегда»: a quoted glob too).
		"git branch --list {--no-list,-f,feat/a,HEAD}", "git branch --format=$_", "git branch --list 'feat/*'", "git log `echo -1`", "git status @x,y",
		"git branch --list 'feat/?'", "git branch --list '[f]eat/a'", "git status @x", "git status x,y", "git log --grep='a(b'",
		// Review round 2 of 0.38.2: edge parentheses (process substitution, PowerShell's `(…)`) and an empty word.
		"git diff <(git branch -f main feat/a)", "git status (git branch -f main feat/a)", "git -C '' --git-dir=x status",
		// Final review of 0.38.2: a quoted or escaped `)` is an argument, not a subshell's parenthesis.
		"git branch ')'", "git branch \\)", "git remote -v ')'",
	];
	for (const step of unsafe) {
		const found = check(`${step} && gh pr create --fill`);
		assert.equal(action(found), "block", step);
		assert.match(String(found?.reason), /runs a step before it lands/, step);
	}
	// A comment ends the line for the shell: `--list` after `#` lists nothing.
	assert.equal(action(check("git branch feat/x main # --list\ngh pr create --fill")), "block");
	// User ruling «Под PowerShell — не безопасен»: the tokenizer reads bash, so under PowerShell no git step is safe.
	assert.equal(action(check("git status && gh pr create --fill", { ...OPTIONS, powershell: true })), "block");
	assert.equal(check("git status && gh pr create --fill"), undefined, "the same step from bash");
	// Review round 3 of 0.38.2: PowerShell's quoting may hide a git call inside any step's arguments.
	assert.equal(action(check("echo hi && gh pr create --fill", { ...OPTIONS, powershell: true })), "block");
	// A subshell's own parentheses are no arguments.
	for (const step of ["( git status )", "(git branch --show-current 2>/dev/null)"]) assert.equal(check(`${step} && gh pr create --fill`), undefined, step);
});

test("a comment hides no landing from the review gate", () => {
	const { head, check, review, base } = repo();
	// Review round 2 of 0.38.2: the apostrophe in the comment opened a quote that swallowed the next line.
	assert.equal(action(check("# Let's open the PR\ngh pr create --fill")), "block", "an unreviewed head");
	review(report(head, "Yes", base));
	assert.equal(check("# Let's open the PR\ngh pr create --fill"), undefined, "a reviewed head lands");
	assert.equal(check("git status # it's fine"), undefined, "a comment alone lands nothing");
	// Review round 3 of 0.38.2: a comment inside a quoted substitution.
	assert.match(String(check('echo "$(true # it\'s\ngh pr create --fill\n)"')?.reason), /can't read where this command lands/);
});

test("the PR record reads PowerShell's split", () => {
	const { dir, root, commit, head, base, check, review } = repo();
	review(report(head, "Yes", base));
	notePr(dir, "t1", "gh pr create --fill", dir, root);
	settlePr(dir, "t1", true, root);
	commit({ "src/a.ts": "export const a = 3;\n" });
	assert.match(String(check("git push")?.reason), /no reviewer verdict recorded/);
});

test("touchedPrs: pushes, opening a PR and answering on one touch a PR; reads and tags don't", () => {
	const cwd = "/repo";
	const cases: Array<[string, Array<{ dir: string; branch?: string }>]> = [
		["git push", [{ dir: cwd }]],
		["git push origin HEAD:feat/y", [{ dir: cwd, branch: "feat/y" }]],
		["git push -u origin feat/z", [{ dir: cwd, branch: "feat/z" }]],
		["git push origin +refs/heads/feat/v", [{ dir: cwd, branch: "feat/v" }]],
		["gh pr create --head feat/w --fill", [{ dir: cwd, branch: "feat/w" }]],
		["gh pr create --fill", [{ dir: cwd }]],
		["gh pr comment 12 -b x", [{ dir: cwd }]],
		["gh pr review 12 --comment -b x", [{ dir: cwd }]],
		["gh api -X POST repos/o/r/pulls/12/comments/3/replies -f body=x", [{ dir: cwd }]],
		["gh api repos/o/r/issues/12/comments -f body=x", [{ dir: cwd }]],
		["git push origin v1.0:refs/tags/v1.0", []],
		["git push --tags", []],
		["git push origin :feat/old", []],
		["git status", []],
		["gh pr view 12", []],
		["gh api repos/o/r/pulls/12", []],
		["gh pr merge 12", []],
	];
	for (const [command, expected] of cases) assert.deepEqual(touchedPrs(command, cwd), expected, command);
});

test("touchedPrs: a push after a plain cd is in that folder", () => {
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "touched-")));
	made.push(repo);
	mkdirSync(join(repo, "sub"));
	assert.deepEqual(touchedPrs("cd sub && git push", repo), [{ dir: join(repo, "sub") }]);
});

test("touchedPrs: at most three, without repeats", () => {
	assert.deepEqual(touchedPrs("git push && git push", "/repo"), [{ dir: "/repo" }]);
	assert.equal(touchedPrs("git push origin a && git push origin b && git push origin c && git push origin d", "/repo").length, 3);
});

const WAIVER = { promptId: "u1", run: "user-waiver" };

test("waiveReview records Waived for HEAD; landing that exact commit asks the user, any other is refused", () => {
	const { dir, root, head, check, commit } = repo();
	assert.deepEqual(waiveReview(dir, WAIVER, root), { waived: [{ dir: realpathSync(dir), sha: head, branch: "feat/a" }], problems: [] });
	for (const landing of ["gh pr create --fill", "git push origin feat/a:main"]) {
		const asked = check(landing);
		assert.equal(asked?.action, "confirm", landing);
		assert.match(asked!.reason!, new RegExp(`${head.slice(0, 7)} has no reviewer Yes: the user waived its review`));
	}
	const next = commit({ "src/b.ts": "export const b = 1;\n" });
	assert.equal(action(check("gh pr create --fill")), "block");
	assert.match(check("gh pr create --fill")!.reason!, new RegExp(`no reviewer verdict recorded for ${next.slice(0, 7)}`));
});

test("a waived commit asks only after every other landing in the command is covered", () => {
	const { root, head, base, git, commit, check, review, dir } = repo();
	review(report(head, "Yes", base));
	git("switch", "-qc", "feat/b");
	commit({ "src/b.ts": "export const b = 1;\n" });
	waiveReview(dir, WAIVER, root);
	git("switch", "-q", "feat/a");
	commit({ "src/c.ts": "export const c = 1;\n" });
	assert.equal(action(check("git push origin feat/b:main feat/a:main")), "block", "the unreviewed feat/a refuses even beside a waived feat/b");
});

test("waiveReview waives nothing on a branch level with its remote base", () => {
	const { dir, root, git } = repo();
	git("switch", "-q", "main");
	const result = waiveReview(dir, WAIVER, root);
	assert.deepEqual(result.waived, []);
	assert.match(result.problems.join("\n"), /^nothing to waive: HEAD [0-9a-f]{7} is not ahead of origin\/main$/);
});

test("in a folder of repositories waiveReview waives each repository whose HEAD is ahead of its remote base", () => {
	const parent = temp("reviews-ws-");
	const root = temp("reviews-ws-records-");
	const a = repo(join(parent, "a"), root);
	const b = repo(join(parent, "b"), root);
	b.git("switch", "-q", "main");
	const result = waiveReview(parent, WAIVER, root);
	assert.deepEqual(result.waived.map((w) => w.sha), [a.head]);
	assert.deepEqual(result.problems, []);
	assert.equal(checkReview("gh pr create --fill", a.dir, parent, OPTIONS, root)?.action, "confirm");
	assert.deepEqual(waiveReview(parent, WAIVER, root, b.dir).waived, [], "from inside a repository only its own HEAD counts");
});

test("a reviewer's report can't claim Waived, and Waived closes the round count like Yes", () => {
	assert.equal(parseReview(report("abc1234", "Waived", "0000aaa")), undefined, "only the user's command records Waived");
	assert.equal(roundNumber([{ verdict: "Waived" }, { verdict: "No" }]), 1);
	assert.equal(roundNumber([{ verdict: "No" }, { verdict: "Waived" }, { verdict: "No" }]), 2);
});

const VERIFIED: ReviewGateOptions = { ...OPTIONS, verifiedAt: () => true };

/** The base moves by an unrelated commit, and the work branch is rebased onto it without conflicts. */
function rebasedOntoMovedBase(r: ReturnType<typeof repo>): string {
	r.git("switch", "-q", "main");
	r.commit({ "src/other.ts": "export const other = 1;\n" });
	r.git("push", "-q", "origin", "main");
	r.git("switch", "-q", "feat/a");
	r.git("rebase", "-q", "main");
	return r.git("rev-parse", "HEAD");
}

test("a Yes carries to a conflict-free rebase of the same change once the checks passed on it", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	const rebased = rebasedOntoMovedBase(r);
	assert.notEqual(rebased, r.head);
	assert.equal(r.check("gh pr create --fill", VERIFIED), undefined);
	const carried = readReports(r.dir, rebased, r.root);
	assert.equal(carried.length, 1);
	assert.equal(carried[0]!.verdict, "Yes");
	assert.match(carried[0]!.report, new RegExp(`carried from ${r.head.slice(0, 7)}`));
});

test("a carried Yes needs the checks to pass on the rebased content first", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	rebasedOntoMovedBase(r);
	const waiting = r.check("gh pr create --fill", { ...OPTIONS, verifiedAt: () => "the checks pass on it: run `npm test`" });
	assert.equal(waiting?.action, "block");
	assert.match(waiting!.reason!, /same change as [0-9a-f]{7}, whose Yes carries over once the checks pass on it: run `npm test`/);
	assert.doesNotMatch(waiting!.reason!, /requesting-code-review/, "a carry waiting for the checks needs no new review");
	assert.equal(action(r.check("gh pr create --fill", OPTIONS)), "block", "no verifiedAt: nothing carries");
});

test("a Yes doesn't carry when a context line, the content or a file name changed", () => {
	// Context: the same added line, but the line above it now reads differently (a resolved conflict).
	const c = repo();
	const reviewed = c.commit({ "src/base.ts": "export const base = 1;\nexport const extra = 2;\n" });
	c.review(report(reviewed, "Yes", c.base));
	c.git("switch", "-q", "main");
	c.commit({ "src/base.ts": "export const base = 10;\n" });
	c.git("push", "-q", "origin", "main");
	c.git("switch", "-qc", "feat/b");
	c.commit({ "src/a.ts": "export const a = 1;\n", "docs/tasks/2026-01-01-a.md": "# A\n", "src/base.ts": "export const base = 10;\nexport const extra = 2;\n" });
	assert.equal(action(c.check("gh pr create --fill", VERIFIED)), "block", "context line changed");

	// Content: an amend that changes what the branch adds.
	const a = repo();
	a.review(report(a.head, "Yes", a.base));
	writeFileSync(join(a.dir, "src/a.ts"), "export const a = 2;\n");
	a.git("commit", "-qam", "amended", "--amend");
	assert.equal(action(a.check("gh pr create --fill", VERIFIED)), "block", "content changed");

	// File name: the same file moved after the Yes.
	const n = repo();
	n.review(report(n.head, "Yes", n.base));
	n.git("mv", "src/a.ts", "src/b.ts");
	n.git("commit", "-qm", "renamed", "--amend");
	assert.equal(action(n.check("gh pr create --fill", VERIFIED)), "block", "renamed");
});

test("a Yes carries when the base changed another part of a file the branch changes", () => {
	const r = repo(undefined, undefined, "one\ntwo\nthree\nfour\nfive\nsix\n");
	const reviewed = r.commit({ "README.md": "one\ntwo\nthree\nfour\nfive\nsix\nseven\n" });
	r.review(report(reviewed, "Yes", r.base));
	r.git("switch", "-q", "main");
	r.commit({ "README.md": "ONE\ntwo\nthree\nfour\nfive\nsix\n" });
	r.git("push", "-q", "origin", "main");
	r.git("switch", "-q", "feat/a");
	r.git("rebase", "-q", "main");
	assert.equal(r.check("gh pr create --fill", VERIFIED), undefined);
});

test("a Yes doesn't carry when a binary file changed after it", () => {
	const r = repo();
	writeFileSync(join(r.dir, "logo.png"), Buffer.from([0, 1, 2, 3, 0, 255]));
	r.git("add", "logo.png");
	r.git("commit", "-qm", "logo");
	const reviewed = r.git("rev-parse", "HEAD");
	r.review(report(reviewed, "Yes", r.base));
	writeFileSync(join(r.dir, "logo.png"), Buffer.from([0, 1, 2, 3, 0, 254]));
	r.git("commit", "-qam", "logo", "--amend");
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block");
});

test("branchRounds counts the review rounds since the branch's last passing verdict", () => {
	const r = repo();
	assert.equal(branchRounds(r.dir, r.dir, r.root), 0);
	r.review(report(r.head, "No", r.base), "p1", "r1");
	r.review(report(r.head, "With fixes", r.base), "p1", "r2");
	assert.equal(branchRounds(r.dir, r.dir, r.root), 1, "parallel reviewers of one prompt are one round");
	const fixed = r.commit({ "src/a.ts": "export const a = 2;\n" });
	r.review(report(fixed, "With fixes", r.head), "p1", "r3");
	assert.equal(branchRounds(r.dir, r.dir, r.root), 2, "a later round in the same prompt still counts");
	const again = r.commit({ "src/a.ts": "export const a = 3;\n" });
	r.review(report(again, "Yes", fixed), "p2");
	assert.equal(branchRounds(r.dir, r.dir, r.root), 0, "a Yes closes the count");
	const more = r.commit({ "src/a.ts": "export const a = 4;\n" });
	r.review(report(more, "No", again), "p3");
	assert.equal(branchRounds(r.dir, r.dir, r.root), 1);
	waiveReview(r.dir, WAIVER, r.root);
	assert.equal(branchRounds(r.dir, r.dir, r.root), 0, "so does the user's waiver");
});

test("checkReviewDispatch refuses a review of unverified edits and asks before a third round", () => {
	const owed = { unverified: true, owed: ["npm test", "npm run lint"], verifyLine: "node kit/scripts/verify.ts", rounds: 0 };
	const blocked = checkReviewDispatch(owed);
	assert.equal(blocked?.action, "block");
	assert.match(blocked!.reason!, /npm test.*npm run lint/);
	assert.match(blocked!.reason!, /node kit\/scripts\/verify\.ts/);
	assert.equal(checkReviewDispatch({ ...owed, rounds: 2 })?.action, "block", "unverified wins over the round question");
	const third = checkReviewDispatch({ ...owed, unverified: false, rounds: 2 });
	assert.equal(third?.action, "confirm");
	assert.match(third!.reason!, /two review rounds without a Yes.*waive-review/s);
	assert.equal(checkReviewDispatch({ ...owed, unverified: false, rounds: 1 }), undefined);
	assert.equal(checkReviewDispatch({ ...owed, owed: [], rounds: 0 }), undefined, "nothing owed: nothing to run first");
});

test("a Yes whose range didn't reach the base doesn't carry", () => {
	const r = repo();
	const partial = r.commit({ "src/b.ts": "export const b = 1;\n" });
	r.review(report(partial, "Yes", r.head));
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block", "landing it is refused: it covers only the last commit");
	r.git("commit", "-q", "--amend", "-m", "reworded");
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block", "a reword doesn't turn it into a whole-branch Yes");
});

test("the newest review of the same change decides: a later No isn't overridden by an older Yes", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	r.git("commit", "-q", "--amend", "-m", "reworded once");
	r.review(report(r.git("rev-parse", "HEAD"), "No", r.base));
	r.git("commit", "-q", "--amend", "-m", "reworded twice");
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block");
	r.review(report(r.git("rev-parse", "HEAD"), "Yes", r.base));
	r.git("commit", "-q", "--amend", "-m", "reworded three times");
	assert.equal(r.check("gh pr create --fill", VERIFIED), undefined, "a newer Yes carries again");
});

test("a Yes doesn't carry when a file's mode changed after it", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	r.git("update-index", "--chmod=+x", "src/a.ts");
	r.git("commit", "-q", "--amend", "--no-edit");
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block");
});

test("a Yes doesn't carry when the same line moved to another place with the same neighbours", () => {
	// Indented, like YAML under one key: no line is a hunk heading, so a one-line-context diff can't tell the places apart.
	const r = repo(undefined, undefined, "  a\n  x\n  b\n  a\n  x\n  b\n");
	const reviewed = r.commit({ "README.md": "  a\n  NEW\n  x\n  b\n  a\n  x\n  b\n" });
	r.review(report(reviewed, "Yes", r.base));
	writeFileSync(join(r.dir, "README.md"), "  a\n  x\n  b\n  a\n  NEW\n  x\n  b\n");
	r.git("commit", "-qam", "moved", "--amend");
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block");
});

test("a Yes whose review chain passes through a waived commit asks at the landing; it doesn't carry", () => {
	const r = repo();
	waiveReview(r.dir, WAIVER, r.root);
	const fixed = r.commit({ "src/a.ts": "export const a = 2;\n" });
	r.review(report(fixed, "Yes", r.head), "p2");
	const asked = r.check("gh pr create --fill");
	assert.equal(asked?.action, "confirm");
	assert.match(asked!.reason!, new RegExp(`${fixed.slice(0, 7)} has a reviewer Yes, but its review chain passes through ${r.head.slice(0, 7)}, whose review the user waived`));
	r.git("commit", "-q", "--amend", "-m", "reworded");
	assert.equal(action(r.check("gh pr create --fill", VERIFIED)), "block", "no carry through a waived commit");
});

test("one question names every waived commit a command lands", () => {
	const r = repo();
	waiveReview(r.dir, WAIVER, r.root);
	r.git("switch", "-qc", "feat/b");
	const b = r.commit({ "src/b.ts": "export const b = 1;\n" });
	waiveReview(r.dir, { promptId: "u2", run: "user-waiver" }, r.root);
	const asked = r.check("git push origin feat/a:main feat/b:main");
	assert.equal(asked?.action, "confirm");
	assert.match(asked!.reason!, new RegExp(r.head.slice(0, 7)));
	assert.match(asked!.reason!, new RegExp(b.slice(0, 7)));
});

test("a carry that no check run here could prove gets the ordinary review reason", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	rebasedOntoMovedBase(r);
	const reason = r.check("gh pr create --fill", { ...OPTIONS, verifiedAt: () => ({ cannot: "no verification commands can be read here" }) })!.reason!;
	assert.match(reason, /no reviewer verdict recorded/);
	assert.match(reason, /requesting-code-review/);
	assert.doesNotMatch(reason, /No new review is needed/);
});

test("a Yes carries for a file that isn't UTF-8", () => {
	const r = repo();
	writeFileSync(join(r.dir, "legacy.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x6f, 0x6b, 0x0a]));
	r.git("add", "legacy.txt");
	r.git("commit", "-qm", "latin-1");
	r.review(report(r.git("rev-parse", "HEAD"), "Yes", r.base));
	rebasedOntoMovedBase(r);
	assert.equal(r.check("gh pr create --fill", VERIFIED), undefined);
});

test("checkWaiverLaunch refuses starting claude or pi with waive-review, and nothing that only mentions it", () => {
	for (const command of [
		'claude -p "/eng-kit:waive-review"',
		"npx @anthropic-ai/claude-code -p /eng-kit:waive-review",
		"echo /eng-kit:waive-review | claude -p",
		'bash -lc "claude -p /eng-kit:waive-review"',
		"timeout 30 claude -p /eng-kit:waive-review",
		'CLAUDE_X=1 claude.exe -p "/waive-review"',
		"pi -p /waive-review",
		'eval "pi -p /waive-review"',
	]) assert.equal(checkWaiverLaunch(command)?.action, "block", command);
	for (const command of [
		'git commit -m "fix(review-gate): refuse starting claude or pi with waive-review"',
		"git commit -F - <<'EOF'\nfix: guard\n\nshell calls that start claude or pi with waive-review are refused\nEOF",
		'gh pr create --title "0.44.0" --body "the guard refuses claude -p /eng-kit:waive-review"',
		'grep -rn "claude -p.*waive-review" lib',
		'node --test --test-name-pattern "starting pi or Claude Code with waive-review" tests/extensions.test.ts',
		"claude --version",
	]) assert.equal(checkWaiverLaunch(command), undefined, command);
});

test("prWithoutYes: a PR and a push to a PR branch need no Yes; landing on the base still does", () => {
	const r = repo();
	const options = { ...OPTIONS, prWithoutYes: true };
	assert.equal(r.check("gh pr create --fill", options), undefined);
	notePr(r.dir, "t1", "gh pr create --fill", r.dir, r.root);
	settlePr(r.dir, "t1", true, r.root);
	assert.equal(r.check("git push origin feat/a", options), undefined, "the PR's own branch");
	assert.equal(action(r.check("git push origin feat/a", OPTIONS)), "block", "without the mode the PR branch is a landing");
	assert.equal(action(r.check("git push origin feat/a:main", options)), "block");
	assert.equal(action(r.check("gh pr merge 7", options)), "confirm", "a PR merge keeps asking");
});

test("checkFastLanding: a push or a new PR needs the fast checks on the commit it sends", () => {
	const r = repo();
	r.git("branch", "other", r.base);
	const seen: string[] = [];
	const missing = { fastAt: (_where: string, sha: string) => (seen.push(sha), "the fast checks pass on it"), verifyLine: "`node kit/verify.ts --only 'npm run lint'` as a command of its own" };
	const cases: Array<[string, string]> = [
		["git push -u origin feat/a", r.head],
		["gh pr create --fill", r.head],
		["git push origin other", r.base],
		[`git push origin ${r.base}:refs/heads/x`, r.base],
		["gh pr create --head other --fill", r.base],
	];
	for (const [command, sent] of cases) {
		seen.length = 0;
		const d = checkFastLanding(command, r.dir, missing);
		assert.equal(d?.action, "block", command);
		assert.match(d!.reason!, /node kit\/verify\.ts --only 'npm run lint'/);
		assert.deepEqual(seen, [sent], `${command} checks the commit it sends`);
	}
	const ok = { fastAt: () => true as const, verifyLine: "x" };
	assert.equal(checkFastLanding("git push -u origin feat/a", r.dir, ok), undefined);
	assert.equal(checkFastLanding("git status && npm test", r.dir, missing), undefined, "no push, no PR");
	assert.equal(checkFastLanding("git push --delete origin x", r.dir, missing), undefined, "deleting a branch sends no commit");
	assert.equal(checkFastLanding("gh pr merge 7", r.dir, missing), undefined, "a merge is the review gate's");
	assert.equal(checkFastLanding("git push -u origin feat/a", r.dir, { fastAt: () => ({ cannot: "no verification commands" }), verifyLine: "x" })?.action, "confirm", "a check it can't make asks, naming why (round 1, R4)");
	const phrase = checkFastLanding("git push -u origin feat/a", r.dir, { ...missing, verifyLine: 'the run_verification tool with only: ["npm run lint"]' });
	assert.match(phrase!.reason!, /: run the run_verification tool with only: \["npm run lint"\], then push again/, "verifyLine is a phrase, as checkReviewDispatch's is");
});

test("sent-commit gate: a commit, switch or amend before the push in one command asks for the push on its own", () => {
	const r = repo();
	const ok = { fastAt: () => true as const, verifyLine: "x" };
	for (const command of ["git add -A && git commit -qm x && git push -u origin feat/a", "git switch -c feat/b && git push -u origin feat/b", "git commit --amend --no-edit && git push"]) {
		const d = checkFastLanding(command, r.dir, ok);
		assert.equal(d?.action, "block", command);
		assert.match(d!.reason!, /as its own command/, command);
	}
	assert.equal(checkFastLanding("git status && npm test && git push -u origin feat/a", r.dir, { ...ok, verify: ["npm test"] }), undefined, "read-only steps and the checks may come first");
});

test("sent-commit gate: an unresolvable source and a working tree that differs from the commit are named", () => {
	const r = repo();
	const missing = { fastAt: () => "the fast checks pass on it", verifyLine: "the checks" };
	const fork = checkFastLanding("gh pr create --head someone:feat/zzz --fill", r.dir, { fastAt: () => true as const, verifyLine: "x" });
	assert.equal(fork?.action, "confirm", "round 2, Q13: it asks, as the plan said");
	assert.match(fork!.reason!, /can't resolve/);
	writeFileSync(join(r.dir, "scratch.ts"), "x\n");
	const dirty = checkFastLanding("git push -u origin feat/a", r.dir, missing);
	assert.match(dirty!.reason!, /scratch\.ts/);
	assert.match(dirty!.reason!, /commit, stash or ignore/);
	const all = checkFastLanding("git push -u origin feat/a", r.dir, { ...missing, label: "Checks", rest: "" });
	assert.match(all!.reason!, /^Checks: /);
	assert.doesNotMatch(all!.reason!, /CI runs the rest/);
});

// ---- Round 2 fixes (0.45.0) ----

test("sent-commit gate: a merge before the push in one command asks for the push on its own (round 2, Q2)", () => {
	const r = repo();
	const d = checkFastLanding("git fetch origin && git merge origin/main && git push", r.dir, { fastAt: () => true as const, verifyLine: "x" });
	assert.equal(d?.action, "block");
	assert.match(d!.reason!, /may commit or move a ref/);
});

test("sent-commit gate: an unresolvable source asks; a PR head's owner is dropped (round 2, Q13)", () => {
	const r = repo();
	const ok = { fastAt: () => true as const, verifyLine: "x" };
	assert.equal(checkFastLanding("gh pr create --head someone:feat/a --fill", r.dir, ok), undefined, "owner:branch names the local branch");
	const d = checkFastLanding("gh pr create --head someone:feat/zzz --fill", r.dir, ok);
	assert.equal(d?.action, "confirm");
	assert.match(d!.reason!, /can't resolve/);
});

test("sent-commit gate: files the key doesn't read aren't named as the difference (round 2, Q14)", () => {
	const r = repo();
	writeFileSync(join(r.dir, "notes.md"), "x\n");
	const d = checkFastLanding("git push -u origin feat/a", r.dir, { fastAt: () => "the checks pass on it", verifyLine: "x", keyed: (_where: string, path: string) => !path.endsWith(".md") });
	assert.doesNotMatch(d!.reason!, /notes\.md|differs/);
});

test("baseChecks: under checks: ci a Yes lands on the base only once every check passed on the commit (round 2 decision)", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	const options = { ...OPTIONS, prWithoutYes: true };
	assert.equal(r.check("git push origin feat/a:main", options), undefined, "a Yes alone, as today");
	const missing = r.check("git push origin feat/a:main", { ...options, baseChecks: () => "the checks pass on it" });
	assert.equal(action(missing), "block");
	assert.match(String((missing as { reason?: string }).reason), /lands on the base once the checks pass on it/);
	assert.equal(r.check("git push origin feat/a:main", { ...options, baseChecks: () => true as const }), undefined);
	assert.equal(r.check("git push origin feat/a", { ...options, baseChecks: () => "the checks pass on it" }), undefined, "a PR branch isn't the base");
});

// ---- Round 3 fixes (0.45.0) ----

test("baseChecks: a PR merge isn't a local landing; a local merge into the base is (round 3, T1)", () => {
	const r = repo();
	r.review(report(r.head, "Yes", r.base));
	const options = { ...OPTIONS, prWithoutYes: true, baseChecks: () => "the checks pass on it" };
	notePr(r.dir, "t1", "gh pr create --fill", r.dir, r.root);
	settlePr(r.dir, "t1", true, r.root);
	const merged = r.check("gh pr merge feat/a --squash", options);
	assert.doesNotMatch(String(merged?.reason ?? ""), /lands on the base once/, "CI ran on the PR's head");
	r.git("switch", "-q", "main");
	const local = r.check("git merge --ff-only feat/a", options);
	assert.equal(action(local), "block");
	assert.match(String(local?.reason), /lands on the base once the checks pass on it/);
});

test("baseChecks: a question joins the waiver's instead of replacing it (round 3, T4)", () => {
	const r = repo();
	recordVerdict(r.dir, r.head, "Waived", { promptId: "p1", run: "user-waiver" }, r.root, { base: r.base });
	const d = r.check("git push origin feat/a:main", { ...OPTIONS, prWithoutYes: true, baseChecks: () => ({ cannot: "no fingerprint" }) });
	assert.equal(action(d), "confirm");
	assert.match(String(d?.reason), /waived its review/);
	assert.match(String(d?.reason), /no fingerprint/);
});

test("sent-commit gate: the difference is named from the repository's top folder, whatever folder the push runs in (round 3, T6)", () => {
	const r = repo();
	mkdirSync(join(r.dir, "sub"));
	writeFileSync(join(r.dir, "scratch.ts"), "x\n");
	const seen: string[] = [];
	checkFastLanding("cd sub && git push -u origin feat/a", r.dir, { fastAt: () => "the checks pass on it", verifyLine: "x", keyed: (where: string) => (seen.push(where), true) });
	assert.deepEqual([...new Set(seen)].map((d) => realpathSync(d)), [realpathSync(r.dir)]);
});
