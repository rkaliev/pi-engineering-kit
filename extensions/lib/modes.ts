/**
 * The gate modes a project declares in its guard config, and the verify config's fast tier (shared byte-for-byte by the
 * Claude Code and pi editions). `checks: "ci"` leaves the slow checks to CI: Stop doesn't ask for them, and a push needs
 * only the `fast` commands to pass on what it pushes. `review: "server"` leaves the review to a reviewer on the PR. Both
 * default to `local`, the strict behaviour; a value the kit doesn't know counts as `local`.
 */

export type ChecksMode = "local" | "ci";
export type ReviewMode = "local" | "server";

export interface Modes {
	checks: ChecksMode;
	review: ReviewMode;
	/** The name of a check whose success on the PR's head counts as the server review. */
	reviewCheck?: string;
	/** What is wrong with the keys, one line each; the key concerned counts as its default. */
	problems: string[];
}

/** The modes in a guard config (`checks`, `review`, `reviewCheck`). */
export function resolveModes(raw: Record<string, unknown>): Modes {
	const problems: string[] = [];
	const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
		const value = raw[key];
		if (value === undefined) return fallback;
		if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
		problems.push(`"${key}" must be one of ${allowed.map((a) => `"${a}"`).join(", ")}; it counts as "${fallback}"`);
		return fallback;
	};
	const modes: Modes = { checks: pick("checks", ["local", "ci"] as const, "local"), review: pick("review", ["local", "server"] as const, "local"), problems };
	const check = raw.reviewCheck;
	if (typeof check === "string" && check.trim() !== "") modes.reviewCheck = check;
	else if (check !== undefined) problems.push(`"reviewCheck" must be a check's name; it is ignored`);
	return modes;
}

/** The verify config's `fast` list: a subset of `commands`; missing, empty or naming an unknown command, every command. */
export function resolveFast(commands: string[], raw: unknown): { fast: string[]; problems: string[] } {
	if (raw === undefined) return { fast: commands, problems: [] };
	if (!Array.isArray(raw) || raw.length === 0 || !raw.every((c): c is string => typeof c === "string")) {
		return { fast: commands, problems: ['"fast" must be a non-empty list of the verification commands; every command counts as fast'] };
	}
	const unknown = raw.filter((c) => !commands.includes(c));
	if (unknown.length > 0) return { fast: commands, problems: [`"fast" names ${unknown.map((c) => `"${c}"`).join(", ")}, which isn't a verification command; every command counts as fast`] };
	return { fast: commands.filter((c) => raw.includes(c)), problems: [] };
}

/** The commands kit-init proposes as the fast tier: linters, type checkers and formatters, by the words they name. */
export function fastCandidates(commands: string[]): string[] {
	return commands.filter((c) => FAST_WORDS.test(c));
}

/** Words that name a linter, a type checker or a formatter in a command. */
const FAST_WORDS = /(^|[^a-z])(lint|typecheck|type-check|tsc|format|prettier|eslint|ruff|mypy|clippy)($|[^a-z])/i;
