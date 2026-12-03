// Configuration, runtime dependencies and parsing helpers every usage source shares.
//
// Every source is read-only and makes no model call. Tokens are read once per call, passed directly in
// Authorization headers, and never printed or returned.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { CommandOutput, HttpResponse, SourceConfig, SourceDeps } from "./types.ts";

const DEFAULT_CF_ACCOUNT_ID = "a698a2e9f1c32fda33b0f75d542ec4a5";
const DEFAULT_CF_DAILY_NEURONS = 10_000;
const WINDOW_BUCKET_MS = 30 * 60_000;

const TZ_OFFSETS: Record<string, string> = {
	UTC: "+00:00",
	GMT: "+00:00",
	EST: "-05:00",
	EDT: "-04:00",
	CST: "-06:00",
	CDT: "-05:00",
	MST: "-07:00",
	MDT: "-06:00",
	PST: "-08:00",
	PDT: "-07:00",
};

function envOr(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
	const value = env[name];

	return value === undefined || value === "" ? fallback : value;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = env[name];

	if (raw === undefined || raw === "") {
		return fallback;
	}

	const parsed = Number(raw);

	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Reads quota source configuration from environment variables with lab defaults. */
export function sourceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SourceConfig {
	const home = env["HOME"] ?? "";
	const ghLimitRaw = env["QUOTA_GITHUB_ACTIONS_LIMIT"];
	const ghLimitParsed = ghLimitRaw ? Number(ghLimitRaw) : Number.NaN;
	const localLlmKeyFile = env["QUOTA_LOCAL_LLM_KEY_FILE"];
	const tmobileFile = env["QUOTA_TMOBILE_FILE"];

	return {
		timeZone: envOr(env, "QUOTA_TZ", "America/Chicago"),
		metaCacheDir: `${envOr(env, "XDG_CACHE_HOME", `${home}/.cache`)}/petalnet-usage`,
		claudeUsageCmd: envOr(env, "QUOTA_CLAUDE_USAGE_CMD", `${home}/.claude/bin/claude-usage`),
		agyCmd: envOr(env, "QUOTA_AGY_CMD", "agy"),
		codexCmd: envOr(env, "QUOTA_CODEX_CMD", "codex"),
		codexSessionsDir: envOr(env, "QUOTA_CODEX_SESSIONS_DIR", `${home}/.codex/sessions`),
		codexUsageScript: envOr(
			env,
			"QUOTA_CODEX_USAGE_SCRIPT",
			fileURLToPath(new URL("codex-usage.ts", import.meta.url)),
		),
		ampCmd: envOr(env, "QUOTA_AMP_CMD", "amp"),
		localLlmUrl: envOr(env, "QUOTA_LOCAL_LLM_URL", "http://10.10.10.152:8080"),
		localLlmKeyFile: localLlmKeyFile === "" ? undefined : localLlmKeyFile,
		vaultCmd: envOr(env, "QUOTA_VAULT_CMD", "vault"),
		cfVaultKey: envOr(env, "QUOTA_CF_VAULT_KEY", "cf-janet-full-token"),
		cfAccountId: envOr(env, "QUOTA_CF_ACCOUNT_ID", DEFAULT_CF_ACCOUNT_ID),
		cfDailyNeurons: envInt(env, "QUOTA_CF_DAILY_NEURONS", DEFAULT_CF_DAILY_NEURONS),
		cfGraphqlUrl: envOr(
			env,
			"QUOTA_CF_GRAPHQL_URL",
			"https://api.cloudflare.com/client/v4/graphql",
		),
		githubOrg: envOr(env, "QUOTA_GITHUB_ORG", "PetalNet"),
		githubTokenFile: envOr(env, "QUOTA_GITHUB_TOKEN_FILE", `${home}/.claude/shared/github-pat`),
		githubApiUrl: envOr(env, "QUOTA_GITHUB_API_URL", "https://api.github.com"),
		githubActionsLimit:
			Number.isFinite(ghLimitParsed) && ghLimitParsed > 0 ? ghLimitParsed : undefined,
		tmobileFile: tmobileFile && tmobileFile !== "" ? tmobileFile : undefined,
		tmobileSshHost: envOr(env, "QUOTA_TMOBILE_SSH_HOST", "dot14"),
		tmobileRemotePath: envOr(env, "QUOTA_TMOBILE_REMOTE_PATH", "~/.claude/state/data-budget.json"),
	};
}

function runCommand(command: string, args: string[], timeoutMs: number): Promise<CommandOutput> {
	return new Promise((resolve) => {
		execFile(
			command,
			args,
			{ encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGTERM" },
			(err, stdout, stderr) => {
				if (!err) {
					resolve({ code: 0, stdout, stderr });

					return;
				}

				const exitCode = typeof err.code === "number" ? err.code : null;

				resolve({
					code: exitCode,
					stdout,
					stderr,
					error: err.killed ? `timed out after ${String(timeoutMs)}ms` : "command failed",
				});
			},
		);
	});
}

async function runHttp(
	url: string,
	init: {
		method?: string | undefined;
		headers?: Record<string, string> | undefined;
		body?: string | undefined;
		timeoutMs?: number | undefined;
	},
): Promise<HttpResponse> {
	const reqInit: RequestInit = {
		method: init.method ?? "GET",
		signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
	};

	if (init.headers !== undefined) {
		reqInit.headers = init.headers;
	}

	if (init.body !== undefined) {
		reqInit.body = init.body;
	}

	const response = await fetch(url, reqInit);
	const text = await response.text();

	return { status: response.status, ok: response.ok, text };
}

/** Real runtime dependencies for reading every quota source. */
export function defaultSourceDeps(): SourceDeps {
	return {
		now: () => Date.now(),
		exec: runCommand,
		http: runHttp,
		readFile: (filePath) => readFileSync(filePath, "utf8"),
	};
}

export function slug(text: string): string {
	// Split and join rather than trimming dashes with /^-+|-+$/, which backtracks polynomially.
	return text
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter(Boolean)
		.join("-");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function fmtInt(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

export function fmtPct(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function utcDateKey(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

export function bucketWindowId(resetAtMs: number): string {
	const rounded = Math.round(resetAtMs / WINDOW_BUCKET_MS) * WINDOW_BUCKET_MS;

	return `${new Date(rounded).toISOString().slice(0, 16)}Z`;
}

export function formatResetShort(ms: number, timeZone: string): string {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(ms));
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";

	return `${get("month")} ${get("day")} ${get("hour")}:${get("minute")}`;
}

export function formatDateShort(ms: number, timeZone: string): string {
	return new Intl.DateTimeFormat("en-US", {
		timeZone,
		month: "short",
		day: "numeric",
	}).format(new Date(ms));
}

export function parseIsoMs(text: string | undefined): number | undefined {
	if (!text) {
		return undefined;
	}

	const ms = Date.parse(text);

	return Number.isNaN(ms) ? undefined : ms;
}

/** Parses `YYYY-MM-DD HH:MM TZ` (as printed by `agy -p /quota`) or ISO timestamps into epoch ms. */
export function parseResetTimestamp(text: string | undefined): number | undefined {
	if (!text) {
		return undefined;
	}

	const trimmed = text.trim();

	if (!trimmed || /^n\/a$/iu.test(trimmed)) {
		return undefined;
	}

	const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?(?:\s+([A-Z]{2,5}))?$/u.exec(
		trimmed,
	);

	if (match) {
		const datePart = match[1] ?? "";
		const hmPart = match[2] ?? "";
		const secPart = match[3] ?? "00";
		const tz = match[4];
		const offset = tz ? TZ_OFFSETS[tz] : undefined;

		if (offset) {
			return parseIsoMs(`${datePart}T${hmPart}:${secPart}${offset}`);
		}
	}

	return parseIsoMs(trimmed);
}
