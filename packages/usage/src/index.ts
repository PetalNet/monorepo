// Usage readers for every limited service and account the lab uses, one module per source:
//   claude         claude.ai's OAuth usage endpoint, through `claude-usage --json` (plain-text fallback)
//   google-ai      agy -p /quota (remaining % inverted to % used)
//   codex          OpenAI's usage report for the ChatGPT login, through codex-usage.ts
//   cloudflare-ai  Workers AI daily neurons via GraphQL (token from `vault get cf-janet-full-token`)
//   github-actions PetalNet org monthly Actions compute dollars (token from shared/github-pat)
//   tmobile        1.2 TB cycle + priority-week meter from dot14 ~/.claude/state/data-budget.json
//   amp            the Amp credit balance and Amp-billed usage `amp usage --details` prints
//   local-llm      the llama.cpp server on the 3080: whether it is up, and its busy slots
//   meta           Muse's Settings > Usage dialog in the restored meta browser session
//
// Every source is read-only and makes no model call. Tokens are read once per call, passed directly in
// Authorization headers, and never printed or returned.
import { readAmp } from "./amp.ts";
import { readClaude } from "./claude.ts";
import { readCloudflareAi } from "./cloudflare-ai.ts";
import { readCodex } from "./codex.ts";
import { readGitHubActions } from "./github-actions.ts";
import { readGoogleAi } from "./google-ai.ts";
import { readLocalLlm } from "./local-llm.ts";
import { META_CACHE_MS, readMeta } from "./meta.ts";
import { readTMobile } from "./tmobile.ts";
import type { ServiceName, ServiceReport, SourceConfig, SourceDeps } from "./types.ts";

export type * from "./types.ts";
export { defaultSourceDeps, parseResetTimestamp, sourceConfigFromEnv } from "./shared.ts";
export * from "./amp.ts";
export * from "./claude.ts";
export * from "./cloudflare-ai.ts";
export * from "./codex.ts";
export * from "./github-actions.ts";
export * from "./google-ai.ts";
export * from "./local-llm.ts";
export * from "./meta.ts";
export * from "./tmobile.ts";

/** A reading older than this is `stale`. Codex's rollout fallback can be hours old. */
const STALE_MS = 15 * 60_000;

/** Meta is sampled every 30 minutes; other sources use the default freshness threshold. */
export function withHealth(report: ServiceReport, nowMs: number): ServiceReport {
	const stale =
		(report.observedAtMs !== undefined &&
			nowMs - report.observedAtMs > (report.service === "meta" ? META_CACHE_MS : STALE_MS)) ||
		/\bstale\s+\d+m\b/u.test(report.summary);

	return { ...report, health: report.status === "ok" ? (stale ? "stale" : "ok") : "error" };
}

/**
 * Reads every lab usage source concurrently. A source that throws, such as a command that cannot be
 * started, becomes that source's error report instead of failing the whole reading.
 */
export async function readAllServices(
	config: SourceConfig,
	deps: SourceDeps,
): Promise<ServiceReport[]> {
	const sources: [ServiceName, () => Promise<ServiceReport>][] = [
		["claude", () => readClaude(config, deps)],
		["google-ai", () => readGoogleAi(config, deps)],
		["codex", () => readCodex(config, deps)],
		["cloudflare-ai", () => readCloudflareAi(config, deps)],
		["github-actions", () => readGitHubActions(config, deps)],
		["tmobile", () => readTMobile(config, deps)],
		["amp", () => readAmp(config, deps)],
		["local-llm", () => readLocalLlm(config, deps)],
		["meta", () => readMeta(config, deps)],
	];
	const reports = await Promise.all(
		sources.map(async ([service, read]): Promise<ServiceReport> => {
			try {
				return await read();
			} catch (thrown) {
				// Only an errno-style code such as ENOEXEC: a message can carry command arguments.
				const code = (thrown as { code?: unknown } | null)?.code;
				const error = typeof code === "string" ? `source failed (${code})` : "source failed";

				return { service, status: "error", summary: error, limits: [], error };
			}
		}),
	);

	return reports.map((report) => withHealth(report, deps.now()));
}

const SERVICE_LABEL_WIDTH = 15;

/** Formats one service report as a single aligned terminal line. */
export function formatServiceLine(report: ServiceReport): string {
	const name = report.service.padEnd(SERVICE_LABEL_WIDTH);

	if (report.status === "error") {
		return `${name} error: ${report.error ?? report.summary}`;
	}

	const plan = report.plan === undefined ? "" : `[${report.plan}] `;

	return `${name} ${plan}${report.summary}${report.health === "stale" ? " (stale)" : ""}`;
}

/** Formats all service reports, one line per service. */
export function formatReport(reports: readonly ServiceReport[]): string {
	return reports.map(formatServiceLine).join("\n");
}
