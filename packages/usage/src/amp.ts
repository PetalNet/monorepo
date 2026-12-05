// Amp: the credit balance and the Amp-billed usage `amp usage --details` prints.
//
// Requests served by a linked Claude or ChatGPT subscription count against that subscription's
// windows, not Amp's credits. So only the "From" table's `Amp` row counts as billed here: summing the
// table would count linked-subscription usage twice. Each linked subscription's own windows go in
// `subscriptions`, one reading per account, since the lab has more than one Claude and ChatGPT
// account and the claude and codex sources each read only one.
import { bucketWindowId, fmtInt, slug } from "./shared.ts";
import type {
	QuotaLimit,
	ServiceReport,
	SourceConfig,
	SourceDeps,
	SubscriptionReading,
} from "./types.ts";

const DAY_MS = 86_400_000;

function parseAmount(text: string | undefined): number | undefined {
	const match = /^\$?([\d,]+(?:\.\d+)?)$/u.exec(text?.trim() ?? "");

	return match?.[1] === undefined ? undefined : Number(match[1].replaceAll(",", ""));
}

/** The report range in whole days, from "Range: <start> to <end> (…; trailing N days)". */
function parseRangeDays(text: string): number | undefined {
	const range = /^Range:\s*(\S+)\s+to\s+(\S+)/mu.exec(text);
	const start = range?.[1] === undefined ? Number.NaN : Date.parse(range[1]);
	const end = range?.[2] === undefined ? Number.NaN : Date.parse(range[2]);

	if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
		return Math.round((end - start) / DAY_MS);
	}

	const trailing = /^Range:.*\btrailing (\d+) days?\b/mu.exec(text)?.[1];

	return trailing === undefined ? undefined : Number(trailing);
}

/**
 * Reads the "## From" table's rows as `{ source, tokens, usd }`. The `Amp` row is usage Amp billed;
 * every other row is a linked model provider connection.
 */
function parseFromTable(text: string): { source: string; tokens: number; usd: number }[] {
	const section = /^## From\s*$([\s\S]*?)(?=^## |(?![\s\S]))/mu.exec(text)?.[1] ?? "";
	const rows = section
		.split(/\r?\n/u)
		.filter((line) => line.trim().startsWith("|"))
		.map((line) =>
			line
				.trim()
				.replace(/^\||\|$/gu, "")
				.split("|")
				.map((cell) => cell.trim()),
		);
	const header = rows[0]?.map((cell) => cell.toLowerCase()) ?? [];
	const sourceAt = header.indexOf("source");
	const tokensAt = header.indexOf("tokens");
	const costAt = header.indexOf("recorded cost");

	if (sourceAt === -1 || tokensAt === -1 || costAt === -1) {
		return [];
	}

	return rows.slice(1).flatMap((cells) => {
		const source = cells[sourceAt];
		const tokens = parseAmount(cells[tokensAt]);
		const usd = parseAmount(cells[costAt]);

		return source === undefined || tokens === undefined || usd === undefined
			? []
			: [{ source, tokens, usd }];
	});
}

const UNIT_MS: Record<string, number> = {
	second: 1_000,
	minute: 60_000,
	hour: 3_600_000,
	day: DAY_MS,
};

/** "5-hour" and "weekly", optionally after a model such as "Fable", as the limit id's window. */
function windowOf(prefix: string, kind: string): string {
	const length = kind === "weekly" ? "7d" : "5h";
	const model = slug(prefix);

	// A model's own weekly limit keeps the claude source's id for it, such as `claude:fable`.
	return model === "" ? length : length === "7d" ? model : `${model}-5h`;
}

/**
 * Each linked Claude and ChatGPT subscription's windows, from lines such as `**Claude Subscription
 * "Claude Main":** weekly limit 12% remaining, resets in 2 days (2026-12-08T10:00Z); Fable weekly
 * limit 83% remaining, resets in 2 days (…); last seen 15 hours ago while Amp used it`. A
 * subscription Amp paused at its limit (`paused by Amp after reaching a usage limit, resumes in 5
 * days (…)`) has its weekly limit fully used until it resumes. Amp reads a Claude subscription's
 * windows when it last used it, so `observedAtMs` is that time; a window whose reset has passed is
 * left out.
 */
export function parseSubscriptions(text: string, nowMs: number): SubscriptionReading[] {
	const lines = text.matchAll(
		/^\*\*(Claude|ChatGPT) Subscription( \(Legacy\))?(?: "([^"\n]{1,80})")?:\*\*(.*)$/gmu,
	);

	return [...lines].map(([, provider = "", legacy, name, rest = ""]) => {
		const service = provider === "Claude" ? "claude" : "codex";
		const account = name ?? `${provider} Subscription${legacy ?? ""}`;
		const limits: QuotaLimit[] = [];
		let observedAtMs: number | undefined;

		for (const segment of rest.split(";").map((part) => part.trim())) {
			const window =
				/^(.{0,40}?)\b(5-hour|weekly) limit (\d+(?:\.\d+)?)% remaining, resets in [^(]{0,64}\(([^)]{1,40})\)/u.exec(
					segment,
				);
			const paused =
				/^paused by Amp after reaching a usage limit, resumes in [^(]{0,64}\(([^)]{1,40})\)/u.exec(
					segment,
				);
			const seen = /^last seen (\d+) (second|minute|hour|day)s? ago/u.exec(segment);

			if (seen?.[1] !== undefined && seen[2] !== undefined) {
				observedAtMs = nowMs - Number(seen[1]) * (UNIT_MS[seen[2]] ?? 0);
			}

			const prefix = window?.[1]?.trim() ?? "";
			const kind = window?.[2] ?? "weekly";
			const usedPct =
				window?.[3] === undefined
					? paused
						? 100
						: undefined
					: Math.round((100 - Number(window[3])) * 10) / 10;
			const resetAtMs = Date.parse(window?.[4] ?? paused?.[1] ?? "");

			if (usedPct === undefined || !Number.isFinite(resetAtMs) || resetAtMs <= nowMs) {
				continue;
			}

			limits.push({
				id: `${service}:${windowOf(prefix, kind)}`,
				label: `${account} ${prefix === "" ? "" : `${prefix} `}${kind}`,
				usedPct,
				windowId: bucketWindowId(resetAtMs),
				resetAtMs,
				...(paused ? { detail: "paused by Amp at its limit" } : {}),
			});
		}

		return { service, account, limits, ...(observedAtMs === undefined ? {} : { observedAtMs }) };
	});
}

/**
 * Parses `amp usage --details`: the credit balance, such as "**Individual credits:** $6.72
 * remaining", and what Amp itself billed over the report's range, from the "From" table's `Amp` row
 * only.
 */
export function parseAmpUsage(text: string, nowMs: number): ServiceReport {
	const balances = [
		...text.matchAll(/\*{0,2}([A-Za-z ]*credits):?\*{0,2}:?\s*\$([\d,]+(?:\.\d+)?) remaining/giu),
	];

	if (balances.length === 0) {
		return {
			service: "amp",
			status: "error",
			summary: "no credit balance in amp usage",
			limits: [],
			error: "no credit balance in amp usage",
		};
	}

	const parts = balances.map(
		([, kind = "credits", amount = "0"]) => `${kind.trim().toLowerCase()} $${amount}`,
	);
	const sources = parseFromTable(text);
	const amp = sources.find((row) => row.source === "Amp");
	const rangeDays = parseRangeDays(text);
	// A parsed table with no `Amp` row means Amp billed nothing in the range.
	const billed =
		sources.length === 0 || rangeDays === undefined
			? undefined
			: { rangeDays, usd: amp?.usd ?? 0, tokens: amp?.tokens ?? 0 };

	if (billed !== undefined) {
		parts.push(
			`Amp-billed ${String(billed.rangeDays)}d $${billed.usd.toFixed(2)} (${fmtInt(billed.tokens)} tokens)`,
		);
	}

	const subscriptions = parseSubscriptions(text, nowMs);

	if (sources.some((row) => row.source !== "Amp")) {
		parts.push("linked subscriptions not counted here");
	}

	return {
		service: "amp",
		status: "ok",
		summary: parts.join(" · "),
		// Credits are a balance, not a percentage window.
		limits: [],
		plan: "credits",
		billed,
		subscriptions,
	};
}

/** Reads the Amp credit balance, what Amp billed, and each linked subscription's windows. */
export async function readAmp(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	const result = await deps.exec(config.ampCmd, ["usage", "--details"], 20_000);

	if (result.code !== 0) {
		const msg = `amp usage failed (exit ${String(result.code)})`;

		return { service: "amp", status: "error", summary: msg, limits: [], error: msg };
	}

	return { ...parseAmpUsage(result.stdout, deps.now()), observedAtMs: deps.now() };
}
