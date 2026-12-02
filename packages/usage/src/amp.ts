// Amp: the credit balance and the Amp-billed usage `amp usage --details` prints.
//
// Requests served by a linked Claude or ChatGPT subscription count against that subscription's
// windows, which the claude and codex sources read. So only the "From" table's `Amp` row counts here:
// summing the table would count linked-subscription usage twice. For the same reason the only
// subscription window read here is the legacy ChatGPT one, which no other source reads: the Claude
// and current ChatGPT lines are the claude and codex sources' 7d windows.
import { bucketWindowId, fmtInt } from "./shared.ts";
import type { QuotaLimit, ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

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

/**
 * The legacy ChatGPT subscription's weekly window, from a line such as `**ChatGPT Subscription
 * (Legacy) "…":** weekly limit 97% remaining, resets in 6 days (2026-12-09T05:11Z)`. A subscription
 * Amp paused at its limit (`paused by Amp after reaching a usage limit, resumes in 5 days (…)`) is
 * fully used until it resumes.
 */
function parseLegacyChatGpt(text: string): QuotaLimit | undefined {
	const line = /^\*\*ChatGPT Subscription \(Legacy\)[^\n]*?:\*\*(.*)$/mu.exec(text)?.[1] ?? "";
	const active =
		/weekly limit (\d+(?:\.\d+)?)% remaining, resets in [^(]{0,64}\(([^)]{1,40})\)/u.exec(line);
	const paused = active
		? null
		: /paused by Amp after reaching a usage limit, resumes in [^(]{0,64}\(([^)]{1,40})\)/u.exec(
				line,
			);
	const usedPct =
		active?.[1] === undefined
			? paused
				? 100
				: undefined
			: Math.round((100 - Number(active[1])) * 10) / 10;
	const resetAtMs = Date.parse(active?.[2] ?? paused?.[1] ?? "");

	if (usedPct === undefined || !Number.isFinite(resetAtMs)) {
		return undefined;
	}

	return {
		id: "amp:chatgpt-legacy:7d",
		label: "Amp's legacy ChatGPT subscription (weekly)",
		usedPct,
		windowId: bucketWindowId(resetAtMs),
		resetAtMs,
		...(paused ? { detail: "paused by Amp at its limit" } : {}),
	};
}

/**
 * Parses `amp usage --details`: the credit balance, such as "**Individual credits:** $6.72
 * remaining", and what Amp itself billed over the report's range, from the "From" table's `Amp` row
 * only.
 */
export function parseAmpUsage(text: string): ServiceReport {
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

	const legacy = parseLegacyChatGpt(text);

	if (legacy !== undefined) {
		parts.push(`legacy ChatGPT ${legacy.detail ?? `${String(legacy.usedPct)}% used`}`);
	}

	if (sources.some((row) => row.source !== "Amp")) {
		parts.push("linked subscriptions not counted here");
	}

	return {
		service: "amp",
		status: "ok",
		summary: parts.join(" · "),
		// Credits are a balance, not a percentage window.
		limits: legacy === undefined ? [] : [legacy],
		plan: "credits",
		billed,
	};
}

/** Reads the Amp credit balance, what Amp billed, and the legacy ChatGPT subscription's window. */
export async function readAmp(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	const result = await deps.exec(config.ampCmd, ["usage", "--details"], 20_000);

	if (result.code !== 0) {
		const msg = `amp usage failed (exit ${String(result.code)})`;

		return { service: "amp", status: "error", summary: msg, limits: [], error: msg };
	}

	return { ...parseAmpUsage(result.stdout), observedAtMs: deps.now() };
}
