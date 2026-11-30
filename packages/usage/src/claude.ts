// Claude: claude.ai's OAuth usage endpoint, through `claude-usage --json` (plain-text fallback).
import {
	slug,
	isRecord,
	asNumber,
	asString,
	fmtPct,
	bucketWindowId,
	formatResetShort,
	parseIsoMs,
} from "./shared.ts";
import type { QuotaLimit, ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

const CLAUDE_STALE_SECONDS = 900;

/** Parses JSON output from `~/.claude/bin/usage --json`. */
export function parseClaudeUsageJson(text: string, nowMs: number, timeZone: string): ServiceReport {
	let parsed: unknown;

	try {
		parsed = JSON.parse(text);
	} catch {
		const msg = "invalid usage JSON";

		return {
			service: "claude",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}

	if (!isRecord(parsed)) {
		return {
			service: "claude",
			status: "error",
			summary: "unexpected usage payload",
			limits: [],
			error: "unexpected usage payload",
		};
	}

	const limits: QuotaLimit[] = [];
	const parts: string[] = [];

	const fivePct = asNumber(parsed["five_hour_pct"]);
	const fiveResetSec = asNumber(parsed["five_hour_resets_at"]) ?? 0;
	const fiveResetIso = asString(parsed["five_hour_resets_at_iso"]);
	const fiveResetMs =
		parseIsoMs(fiveResetIso) ?? (fiveResetSec > 0 ? fiveResetSec * 1_000 : undefined);

	if (fivePct !== undefined && (fiveResetMs !== undefined || fivePct > 0)) {
		const resetLabel =
			fiveResetMs === undefined ? undefined : formatResetShort(fiveResetMs, timeZone);

		limits.push({
			id: "claude:5h",
			label: "Claude 5h",
			usedPct: fivePct,
			windowId: fiveResetMs === undefined ? undefined : bucketWindowId(fiveResetMs),
			resetAtMs: fiveResetMs,
			resetLabel,
		});

		parts.push(
			resetLabel ? `5h ${fmtPct(fivePct)}% (resets ${resetLabel})` : `5h ${fmtPct(fivePct)}%`,
		);
	} else {
		parts.push("5h idle");
	}

	const sevenPct = asNumber(parsed["seven_day_pct"]);
	const sevenResetIso = asString(parsed["seven_day_resets_at_iso"]);
	const sevenResetMs = parseIsoMs(sevenResetIso);
	const sevenResetLabel =
		sevenResetMs === undefined ? undefined : formatResetShort(sevenResetMs, timeZone);

	if (sevenPct !== undefined) {
		limits.push({
			id: "claude:7d",
			label: "Claude 7d",
			usedPct: sevenPct,
			windowId: sevenResetMs === undefined ? undefined : bucketWindowId(sevenResetMs),
			resetAtMs: sevenResetMs,
			resetLabel: sevenResetLabel,
		});

		parts.push(`7d ${fmtPct(sevenPct)}%`);
	}

	const raw = isRecord(parsed["raw"]) ? parsed["raw"] : undefined;
	const rawLimits = raw && Array.isArray(raw["limits"]) ? raw["limits"] : [];

	for (const entry of rawLimits) {
		if (!isRecord(entry) || asString(entry["kind"]) !== "weekly_scoped") {
			continue;
		}

		const pct = asNumber(entry["percent"]);

		if (pct === undefined) {
			continue;
		}

		const scope = isRecord(entry["scope"]) ? entry["scope"] : undefined;
		const model = scope && isRecord(scope["model"]) ? scope["model"] : undefined;
		const name = asString(model?.["display_name"]) ?? asString(scope?.["surface"]) ?? "scoped";
		const scopedResetMs = parseIsoMs(asString(entry["resets_at"])) ?? sevenResetMs;
		const scopedResetLabel =
			scopedResetMs === undefined ? sevenResetLabel : formatResetShort(scopedResetMs, timeZone);

		limits.push({
			id: `claude:${slug(name)}`,
			label: `Claude ${name}`,
			usedPct: pct,
			windowId: scopedResetMs === undefined ? undefined : bucketWindowId(scopedResetMs),
			resetAtMs: scopedResetMs,
			resetLabel: scopedResetLabel,
		});

		parts.push(`${name} ${fmtPct(pct)}%`);
	}

	if (sevenResetLabel) {
		parts.push(`resets ${sevenResetLabel}`);
	}

	const scrapedSec = asNumber(parsed["scraped_at"]);

	if (scrapedSec !== undefined) {
		const ageSec = Math.floor(nowMs / 1_000) - scrapedSec;

		if (ageSec > CLAUDE_STALE_SECONDS) {
			parts.push(`stale ${String(Math.floor(ageSec / 60))}m`);
		}
	}

	return {
		service: "claude",
		status: "ok",
		summary: parts.join(" · "),
		limits,
		observedAtMs: scrapedSec === undefined ? undefined : scrapedSec * 1_000,
		plan: asString(parsed["subscription_type"]),
		idleLimits: fivePct === 0 && fiveResetMs === undefined ? ["claude:5h"] : [],
	};
}

/**
 * A scoped weekly segment such as "Fable 17%": a name, whitespace, then the percent. Parsed by
 * splitting at the last whitespace, since a regex with a lazy name and `\s+` backtracks
 * polynomially.
 */
function parseScoped(seg: string): { name: string; usedPct: number } | undefined {
	if (!seg.endsWith("%")) {
		return undefined;
	}

	const body = seg.slice(0, -1);
	let cut = body.length;

	while (cut > 0 && !/\s/u.test(body.charAt(cut - 1))) {
		cut -= 1;
	}

	const name = body.slice(0, cut).trimEnd();
	const pct = body.slice(cut);

	return cut > 0 && /^[A-Za-z][\w -]*$/u.test(name) && /^\d+(?:\.\d+)?$/u.test(pct)
		? { name, usedPct: Number(pct) }
		: undefined;
}

/** Parses plain-text output from `~/.claude/bin/usage` ("5h … · 7d N% · Fable N%"). */
export function parseClaudeUsageText(text: string, _nowMs: number): ServiceReport {
	const line = text.trim().split(/\r?\n/u)[0]?.trim() ?? "";

	if (!line) {
		return {
			service: "claude",
			status: "error",
			summary: "empty output from usage",
			limits: [],
			error: "empty output from usage",
		};
	}

	const limits: QuotaLimit[] = [];
	const segments = line
		.split("·")
		.map((s) => s.trim())
		.filter(Boolean);

	for (const seg of segments) {
		if (/\b5h\s+idle\b/iu.test(seg)) {
			continue;
		}

		const sevenMatch = /\b7d\s+(\d+(?:\.\d+)?)%/iu.exec(seg);

		if (sevenMatch) {
			limits.push({
				id: "claude:7d",
				label: "Claude 7d",
				usedPct: Number(sevenMatch[1]),
			});

			continue;
		}

		const fiveMatch = /(?:^|[^\w])(?:5h\s+)?(\d+(?:\.\d+)?)%$/u.exec(seg);

		if (fiveMatch && !/[a-z]{3,}/iu.test(seg.replace(/5h/iu, ""))) {
			limits.push({
				id: "claude:5h",
				label: "Claude 5h",
				usedPct: Number(fiveMatch[1]),
			});

			continue;
		}

		const scoped = parseScoped(seg);

		if (scoped) {
			limits.push({
				id: `claude:${slug(scoped.name)}`,
				label: `Claude ${scoped.name}`,
				usedPct: scoped.usedPct,
			});
		}
	}

	if (limits.length === 0 && !/\b5h\s+idle\b/iu.test(line)) {
		return {
			service: "claude",
			status: "error",
			summary: "could not parse usage",
			limits: [],
			error: "could not parse usage",
		};
	}

	const cleaned = line.replace(/^[\p{Extended_Pictographic}\p{Emoji_Presentation}\s]+/u, "").trim();

	return {
		service: "claude",
		status: "ok",
		summary: cleaned || line,
		limits,
	};
}

/** Reads Claude quota via `~/.claude/bin/usage --json` (falling back to plain text). */
export async function readClaude(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	const result = await deps.exec(config.claudeUsageCmd, ["--json"], 15_000);

	if (result.code !== 0) {
		const msg = `quota command failed (exit ${String(result.code)})`;

		return {
			service: "claude",
			status: "error",
			summary: msg,
			limits: [],
			error: msg,
		};
	}

	const trimmed = result.stdout.trim();

	if (trimmed.startsWith("{")) {
		return parseClaudeUsageJson(trimmed, deps.now(), config.timeZone);
	}

	return parseClaudeUsageText(trimmed, deps.now());
}
