// Google AI plan: agy -p /quota (remaining % inverted to % used).
import { slug, fmtPct, bucketWindowId, formatResetShort, parseResetTimestamp } from "./shared.ts";
import type { QuotaLimit, ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

const ANSI_RE = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-9;]*[a-zA-Z]`, "gu");

/** Parses `agy -p /quota` (both TSV non-TTY and aligned TTY tables) into % used limits. */
export function parseAgyQuota(
	text: string,
	nowMs: number,
	timeZone = "America/Chicago",
): ServiceReport {
	const cleaned = text.replace(ANSI_RE, "");
	const lines = cleaned.split(/\r?\n/u);
	const limits: QuotaLimit[] = [];
	const inactiveLimits: string[] = [];
	const poolSummary = new Map<string, string[]>();

	for (const rawLine of lines) {
		const line = rawLine.trim();

		if (!line || /^quota:?$/iu.test(line)) {
			continue;
		}

		const cols = line.includes("\t")
			? line.split("\t").map((c) => c.trim())
			: line.split(/\s{2,}/u).map((c) => c.trim());

		if (cols.length < 3) {
			continue;
		}

		const pool = cols[0] ?? "";
		const windowDesc = cols[1] ?? "";
		const pctMatch = /^(\d+(?:\.\d+)?)%$/u.exec(cols[2] ?? "");
		const resetText = cols[3];

		if (!pool) {
			continue;
		}

		const windowTag = /five\s*hour|5h/iu.test(windowDesc)
			? "5h"
			: /weekly|7d/iu.test(windowDesc)
				? "7d"
				: slug(windowDesc);
		const id = `google-ai:${slug(pool)}:${windowTag}`;

		if (cols[2]?.toLowerCase() === "disabled") {
			inactiveLimits.push(id);
		}

		if (!pctMatch) {
			continue;
		}

		const remainingPct = Number(pctMatch[1]);

		if (!Number.isFinite(remainingPct)) {
			continue;
		}

		const usedPct = Math.max(0, Math.min(100, Math.round((100 - remainingPct) * 10) / 10));
		const parsedReset = parseResetTimestamp(resetText);
		// agy prints 1970-01-01T00:00:00Z for a pool with no running window: no reset, not epoch 0.
		const noReset = parsedReset !== undefined && parsedReset <= 0;
		const resetAtMs = noReset ? undefined : parsedReset;
		const windowId = resetAtMs === undefined ? undefined : bucketWindowId(resetAtMs);
		const fallbackReset = resetText === "" || noReset ? undefined : resetText;
		const resetLabel =
			resetAtMs === undefined ? fallbackReset : formatResetShort(resetAtMs, timeZone);

		limits.push({
			id,
			label: `Google AI ${pool} ${windowTag}`,
			usedPct,
			windowId,
			resetAtMs,
			resetLabel,
			idle:
				usedPct === 0 &&
				windowTag === "5h" &&
				resetAtMs !== undefined &&
				Math.abs(resetAtMs - nowMs - 5 * 60 * 60_000) <= 30_000
					? true
					: undefined,
			detail: `${fmtPct(remainingPct)}% remaining`,
		});

		const existing = poolSummary.get(pool) ?? [];

		existing.push(`${windowTag} ${fmtPct(usedPct)}%`);
		poolSummary.set(pool, existing);
	}

	if (limits.length === 0) {
		return {
			service: "google-ai",
			status: "error",
			summary: "no quota rows parsed",
			limits: [],
			error: "no quota rows parsed",
		};
	}

	const summaryParts: string[] = [];

	for (const [pool, entries] of poolSummary) {
		summaryParts.push(`${pool} ${entries.join(" / ")}`);
	}

	return {
		service: "google-ai",
		status: "ok",
		summary: `${summaryParts.join(" · ")} (used)`,
		limits,
		observedAtMs: nowMs,
		inactiveLimits,
	};
}

/** Reads Google AI plan pools via `agy -p /quota`. */
export async function readGoogleAi(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	const result = await deps.exec(config.agyCmd, ["-p", "/quota"], 25_000);

	if (result.code !== 0) {
		const msg = `quota command failed (exit ${String(result.code)})`;

		return {
			service: "google-ai",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}

	return parseAgyQuota(result.stdout, deps.now(), config.timeZone);
}
