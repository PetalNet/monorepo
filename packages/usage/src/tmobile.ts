// T-Mobile: 1.2 TB cycle + priority-week meter from dot14 ~/.claude/state/data-budget.json.
import {
	isRecord,
	asNumber,
	asString,
	fmtInt,
	fmtPct,
	utcDateKey,
	formatDateShort,
	parseIsoMs,
} from "./shared.ts";
import type { QuotaLimit, ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

const TMOBILE_STALE_MS = 60 * 60_000;

/** Parses the data-budget-meter JSON snapshot into cycle and priority-week limits. */
export function parseTMobileBudget(raw: unknown, nowMs: number, timeZone: string): ServiceReport {
	if (!isRecord(raw) || !isRecord(raw["last"])) {
		return {
			service: "tmobile",
			status: "error",
			summary: "invalid data-budget payload",
			limits: [],
			error: "invalid data-budget payload",
		};
	}

	const last = raw["last"];
	const totalGb = asNumber(last["total_gb"]);
	const budgetGb = asNumber(last["budget_gb"]);

	if (totalGb === undefined || budgetGb === undefined || budgetGb <= 0) {
		return {
			service: "tmobile",
			status: "error",
			summary: "missing total_gb or budget_gb",
			limits: [],
			error: "missing total_gb or budget_gb",
		};
	}

	const cyclePct = Math.round((asNumber(last["pct"]) ?? (totalGb / budgetGb) * 100) * 10) / 10;
	const cycleKey =
		asString(raw["cycle"]) ?? asString(last["cycle_start"])?.slice(0, 10) ?? utcDateKey(nowMs);
	const cycleEndMs = parseIsoMs(asString(last["cycle_end"]));
	const cycleEndLabel =
		cycleEndMs === undefined ? undefined : formatDateShort(cycleEndMs, timeZone);
	const cycleDetail = `${totalGb.toFixed(1)}/${fmtInt(budgetGb)} GB`;

	const limits: QuotaLimit[] = [
		{
			id: "tmobile:cycle",
			label: "T-Mobile cycle data",
			usedPct: cyclePct,
			windowId: `cycle:${cycleKey}`,
			resetAtMs: cycleEndMs,
			resetLabel: cycleEndLabel,
			detail: cycleDetail,
		},
	];

	const parts: string[] = [
		cycleEndLabel
			? `${cycleDetail} (${fmtPct(cyclePct)}%, resets ${cycleEndLabel})`
			: `${cycleDetail} (${fmtPct(cyclePct)}%)`,
	];

	const priorityGb = asNumber(last["priority_week_gb"]);
	const priorityBudget = asNumber(last["priority_week_budget_gb"]);
	const priorityPctRaw = asNumber(last["priority_week_pct"]);
	const weekStart = asString(last["week_start"]);

	if (priorityGb !== undefined && priorityBudget !== undefined && priorityBudget > 0) {
		const priorityPct =
			Math.round((priorityPctRaw ?? (priorityGb / priorityBudget) * 100) * 10) / 10;
		const weekStartMs = parseIsoMs(weekStart);
		const weekEndMs = weekStartMs === undefined ? undefined : weekStartMs + 7 * 86_400_000;
		const weekKey = weekStart ? weekStart.slice(0, 10) : utcDateKey(nowMs);
		const priorityDetail = `${priorityGb.toFixed(1)}/${fmtInt(priorityBudget)} GB`;

		limits.push({
			id: "tmobile:priority-week",
			label: "T-Mobile priority week",
			usedPct: priorityPct,
			windowId: `week:${weekKey}`,
			resetAtMs: weekEndMs,
			resetLabel: weekEndMs === undefined ? undefined : formatDateShort(weekEndMs, timeZone),
			detail: priorityDetail,
		});

		parts.push(`priority wk ${priorityDetail} (${fmtPct(priorityPct)}%)`);
	}

	const sampleMs = parseIsoMs(asString(last["t"]));

	if (sampleMs !== undefined && nowMs - sampleMs > TMOBILE_STALE_MS) {
		parts.push(`stale ${String(Math.floor((nowMs - sampleMs) / 60_000))}m`);
	}

	return {
		service: "tmobile",
		status: "ok",
		summary: parts.join(" · "),
		limits,
	};
}

/** Reads T-Mobile data budget from a local file override or `dot14` over SSH. */
export async function readTMobile(config: SourceConfig, deps: SourceDeps): Promise<ServiceReport> {
	let rawText: string;

	if (config.tmobileFile) {
		try {
			rawText = deps.readFile(config.tmobileFile);
		} catch {
			return {
				service: "tmobile",
				status: "error",
				summary: "cannot read data-budget file",
				limits: [],
				error: "cannot read data-budget file",
			};
		}
	} else {
		const result = await deps.exec(
			"ssh",
			[
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=5",
				"--",
				config.tmobileSshHost,
				"cat",
				config.tmobileRemotePath,
			],
			15_000,
		);

		if (result.code !== 0) {
			const msg = `data-budget ssh failed (exit ${String(result.code)})`;

			return {
				service: "tmobile",
				status: "error",
				summary: msg,
				limits: [],
				error: msg,
			};
		}

		rawText = result.stdout;
	}

	try {
		return parseTMobileBudget(JSON.parse(rawText), deps.now(), config.timeZone);
	} catch {
		return {
			service: "tmobile",
			status: "error",
			summary: "invalid json from data-budget meter",
			limits: [],
			error: "invalid json from data-budget meter",
		};
	}
}
