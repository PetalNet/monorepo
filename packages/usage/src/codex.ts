// Codex: OpenAI's usage report for the ChatGPT login, through codex-usage.ts.
import {
	slug,
	isRecord,
	asNumber,
	asString,
	fmtPct,
	bucketWindowId,
	formatResetShort,
} from "./shared.ts";
import type { QuotaLimit, ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

/** Parses Codex rate limits by duration, using field names for older snapshots with no duration. */
export function parseCodexRateLimits(raw: unknown, nowMs: number, timeZone: string): ServiceReport {
	if (!isRecord(raw)) {
		return {
			service: "codex",
			status: "ok",
			summary: "signed in (no usage snapshot yet)",
			limits: [],
		};
	}

	const limits: QuotaLimit[] = [];
	const parts: string[] = [];

	for (const field of ["primary", "secondary"]) {
		const window = raw[field];
		const entry = isRecord(window) ? window : undefined;
		const pct = asNumber(entry?.["used_percent"]);
		const minutes = asNumber(entry?.["window_minutes"]);
		const short =
			minutes === undefined ? (field === "primary" ? "5h" : "7d") : minutes >= 1_440 ? "7d" : "5h";
		const id = `codex:${short}`;

		if (pct === undefined) {
			continue;
		}

		const resetSec = asNumber(entry?.["resets_at"]);
		const resetAtMs = resetSec === undefined ? undefined : resetSec * 1_000;

		if (resetAtMs !== undefined && resetAtMs <= nowMs) {
			parts.push(`${short} 0% (reset)`);

			continue;
		}

		const resetLabel = resetAtMs === undefined ? undefined : formatResetShort(resetAtMs, timeZone);

		limits.push({
			id,
			label: `Codex ${short}`,
			usedPct: pct,
			windowId: resetAtMs === undefined ? undefined : bucketWindowId(resetAtMs),
			resetAtMs,
			resetLabel,
		});

		parts.push(
			resetLabel ? `${short} ${fmtPct(pct)}% (resets ${resetLabel})` : `${short} ${fmtPct(pct)}%`,
		);
	}

	return {
		service: "codex",
		status: "ok",
		summary: parts.length > 0 ? parts.join(" · ") : "signed in (no usage snapshot yet)",
		limits,
	};
}

/**
 * Parses the snapshot `codex-usage.ts --json` prints. Its 5-hour and weekly windows keep the ids
 * `codex:5h` and `codex:7d`; every other window OpenAI reports, such as a model's own limit or the
 * shared ChatGPT and Codex allowance, gets `codex:` and a slug of the path that names it.
 */
export function parseCodexSnapshot(raw: unknown, nowMs: number, timeZone: string): ServiceReport {
	if (!isRecord(raw) || raw["awaiting"] !== false) {
		return {
			service: "codex",
			status: "error",
			summary: "no Codex usage reading",
			limits: [],
			error: "no Codex usage reading",
		};
	}

	const main = parseCodexRateLimits(
		{
			primary: {
				used_percent: raw["five_hour_pct"],
				window_minutes: 300,
				resets_at: raw["five_hour_resets_at"],
			},
			secondary: {
				used_percent: raw["seven_day_pct"],
				window_minutes: 10_080,
				resets_at: raw["seven_day_resets_at"],
			},
		},
		nowMs,
		timeZone,
	);
	const limits = [...main.limits];
	const parts = main.limits.length > 0 ? [main.summary] : [];
	const ids = new Set(limits.map((limit) => limit.id));
	const windows = Array.isArray(raw["windows"]) ? raw["windows"] : [];

	for (const window of windows) {
		const entry = isRecord(window) ? window : {};
		const pct = asNumber(entry["used_pct"]);
		const name = asString(entry["id"]);
		const resetSec = asNumber(entry["resets_at"]);
		const resetAtMs = resetSec === undefined ? undefined : resetSec * 1_000;
		const minutes = asNumber(entry["window_minutes"]);
		const length = minutes === undefined ? undefined : minutes >= 1_440 ? "7d" : "5h";
		// The window already reported as codex:5h or codex:7d, whatever path it came from.
		const sameAsMain =
			["rate_limit.primary_window", "rate_limit.secondary_window", "primary", "secondary"].includes(
				name ?? "",
			) ||
			main.limits.some(
				(limit) =>
					limit.id === `codex:${length ?? ""}` &&
					limit.usedPct === pct &&
					limit.resetAtMs === resetAtMs,
			);

		// A spend cap is dollars, not a usage window, so it is logged but never alerted on.
		if (pct === undefined || name === undefined || sameAsMain || name.startsWith("spend_control")) {
			continue;
		}

		const id = `codex:${slug(name)}${length === undefined ? "" : `:${length}`}`;

		if (ids.has(id) || (resetAtMs !== undefined && resetAtMs <= nowMs)) {
			continue;
		}

		ids.add(id);

		const resetLabel = resetAtMs === undefined ? undefined : formatResetShort(resetAtMs, timeZone);

		limits.push({
			id,
			label: `Codex ${name}`,
			usedPct: pct,
			windowId: resetAtMs === undefined ? undefined : bucketWindowId(resetAtMs),
			resetAtMs,
			resetLabel,
		});

		parts.push(`${name} ${fmtPct(pct)}%${resetLabel ? ` (resets ${resetLabel})` : ""}`);
	}

	const reached = asString(raw["rate_limit_reached_type"]);
	const scrapedSec = asNumber(raw["scraped_at"]);
	const ageSec = asNumber(raw["snapshot_age_sec"]) ?? 0;

	if (reached !== undefined) {
		parts.push(`limit reached (${reached})`);
	}

	const credits = asNumber(raw["credits_balance"]);
	const resets = asNumber(raw["reset_credits"]);

	if (credits !== undefined && credits > 0) {
		parts.push(`credits ${String(credits)}`);
	}

	if (resets !== undefined && resets > 0) {
		parts.push(`${String(resets)} reset credits`);
	}

	if (raw["source"] === "rollout") {
		parts.push("from a session rollout");
	}

	return {
		service: "codex",
		status: "ok",
		summary: parts.length > 0 ? parts.join(" · ") : "no limits reported",
		limits,
		plan: asString(raw["plan"]),
		observedAtMs: scrapedSec === undefined ? undefined : (scrapedSec - ageSec) * 1_000,
		// A weekly-only plan, such as prolite, has no 5-hour clock.
		inactiveLimits:
			raw["five_hour_pct"] === null && typeof raw["seven_day_pct"] === "number" ? ["codex:5h"] : [],
	};
}

/** Reads Codex usage with codex-usage.ts, which asks OpenAI's usage endpoint and runs no Codex. */
export async function readCodex(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	// Long enough for a token refresh to finish: a kill between OpenAI rotating the refresh token
	// and the save would lose the login.
	const result = await deps.exec(process.execPath, [config.codexUsageScript, "--json"], 150_000);
	let raw: unknown;

	try {
		raw = result.code === 0 ? JSON.parse(result.stdout) : undefined;
	} catch {
		raw = undefined;
	}

	const report = parseCodexSnapshot(raw, deps.now(), config.timeZone);

	// The collector publishes this as Astrolabe's codex-usage.json, so nothing asks OpenAI twice.
	return raw === undefined ? report : { ...report, raw };
}
