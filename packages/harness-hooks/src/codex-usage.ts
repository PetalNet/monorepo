#!/usr/bin/env node
// Reads Codex's rate-limit usage as OpenAI reports it. It asks live first, with the same read-only
// request the Codex CLI's `/status` makes (`GET chatgpt.com/backend-api/wham/usage` with the ChatGPT
// login in ~/.codex/auth.json), so it neither runs Codex nor spends any usage. It falls back to the
// newest session rollout under ~/.codex/sessions, where the Codex CLI records `rate_limits` on every
// turn. Windows are told apart by their length (5 hours or 7 days), not by the primary or secondary
// slot, and `windows` lists every window the report holds, under whatever name OpenAI gives it.
//
// When the login's access token is about to expire it refreshes it as the Codex CLI does and saves
// the rotated tokens back to auth.json. It never prints a token.
//
// Prints a summary for a person and exits 3 when a limit has stopped requests, so a caller can
// back off. With --json it prints the snapshot `snapshot` returns and exits 0.
//
// No dependencies outside this package, so Node runs it from the source tree by stripping its types.
import {
	globSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

type JsonRecord = Record<string, unknown>;

interface Reading {
	/** OpenAI's rate limits in the shape a rollout records them, snake_case. */
	limits: JsonRecord;
	/** Epoch seconds the limits were true at. */
	observedAt: number;
	/** Where the limits came from: OpenAI's usage report, or a Codex session rollout. */
	source: "live" | "rollout";
}

const LIVE_DEADLINE_MS = 20_000;

/** A window this long or longer is the weekly one. */
const DAY_MINUTES = 24 * 60;

/** How many of the newest rollouts are searched, since the very latest may record no limits. */
const ROLLOUTS_SEARCHED = 8;

const isRecord = (value: unknown): value is JsonRecord =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const recordOf = (value: unknown): JsonRecord => (isRecord(value) ? value : {});

/** A figure Codex gives as a number or, for the credit balance, as a decimal string. */
const numberOrNull = (value: unknown): number | null => {
	const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;

	return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
};

const nowSeconds = () => Date.now() / 1000;

/** A countdown in its two most significant units, such as 5d 15h, 3h 12m or 12m. */
const formatDuration = (milliseconds: number): string => {
	const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
	const days = Math.floor(minutes / 1_440);
	const hours = Math.floor((minutes % 1_440) / 60);

	if (days > 0) {
		return `${String(days)}d ${String(hours)}h`;
	}

	return hours > 0 ? `${String(hours)}h ${String(minutes % 60)}m` : `${String(minutes)}m`;
};

/** Every `rate_limits` object in a rollout line, in the order the line holds them. */
function* rateLimitsIn(value: unknown): Generator<JsonRecord> {
	if (Array.isArray(value)) {
		for (const item of value) {
			yield* rateLimitsIn(item);
		}

		return;
	}

	if (!isRecord(value)) {
		return;
	}

	for (const [key, item] of Object.entries(value)) {
		if (key === "rate_limits" && isRecord(item)) {
			yield item;
		} else {
			yield* rateLimitsIn(item);
		}
	}
}

/** The last rate limits the newest rollouts record, as old as the rollout that holds them. */
const rolloutRateLimits = (): Reading | null => {
	const sessions = path.join(homedir(), ".codex", "sessions");
	const rollouts = globSync("**/*.jsonl", { cwd: sessions })
		.map((name) => {
			const file = path.join(sessions, name);

			return { file, modifiedAt: statSync(file).mtimeMs / 1000 };
		})
		.toSorted((a, b) => b.modifiedAt - a.modifiedAt);

	for (const { file, modifiedAt } of rollouts.slice(0, ROLLOUTS_SEARCHED)) {
		let limits: JsonRecord = {};

		try {
			for (const line of readFileSync(file, "utf8").split("\n")) {
				try {
					limits = Array.from(rateLimitsIn(JSON.parse(line))).at(-1) ?? limits;
				} catch {
					// A line that is not JSON, such as one cut off mid-write, records nothing.
				}
			}
		} catch {
			continue;
		}

		if (Object.keys(limits).length > 0) {
			return { limits, observedAt: modifiedAt, source: "rollout" };
		}
	}

	return null;
};

/** Where the Codex CLI keeps its ChatGPT login, `auth.json`. */
const codexHome = () => process.env["CODEX_HOME"] ?? path.join(homedir(), ".codex");

/** The usage endpoint the Codex CLI's `account/rateLimits/read` asks; reading it spends nothing. */
const USAGE_URL = process.env["CODEX_USAGE_URL"] ?? "https://chatgpt.com/backend-api/wham/usage";

/**
 * The Codex CLI's own OAuth client and token endpoint. Both are fixed here rather than taken from
 * auth.json's `oauth_provenance`, so the refresh token only ever goes to OpenAI's host.
 */
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_URL =
	process.env["CODEX_REFRESH_TOKEN_URL_OVERRIDE"] ?? "https://auth.openai.com/oauth/token";

/** The Codex CLI refreshes a token this close to expiry, or a login refreshed this long ago. */
const REFRESH_BEFORE_EXPIRY_SECONDS = 5 * 60;
const REFRESH_INTERVAL_SECONDS = 8 * 24 * 60 * 60;

/** A refresh lock older than this was left by a process that died holding it. */
const LOCK_STALE_MS = 120_000;

const sleep = (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** The `exp` claim of a JWT, in epoch seconds. */
const jwtExpiry = (token: string): number | null => {
	try {
		const claims: unknown = JSON.parse(
			Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
		);

		return numberOrNull(recordOf(claims)["exp"]);
	} catch {
		return null;
	}
};

const readAuth = (file: string): JsonRecord => recordOf(JSON.parse(readFileSync(file, "utf8")));

/** A field that should be text, or "" when it is anything else. */
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const needsRefresh = (auth: JsonRecord): boolean => {
	const tokens = recordOf(auth["tokens"]);
	const expiry = jwtExpiry(textOf(tokens["access_token"]));

	if (expiry !== null) {
		return expiry <= nowSeconds() + REFRESH_BEFORE_EXPIRY_SECONDS;
	}

	const lastRefresh = Date.parse(textOf(auth["last_refresh"])) / 1000;

	return Number.isFinite(lastRefresh) && lastRefresh < nowSeconds() - REFRESH_INTERVAL_SECONDS;
};

/**
 * Refreshes the login the way the Codex CLI does, and saves the new tokens back to `auth.json`,
 * because the refresh token rotates and the old one stops working. One process refreshes at a time;
 * a process that waits re-reads the file another refreshed. The login is saved only when it is
 * still the one this process read, so a login made meanwhile is never overwritten.
 */
const refreshAuth = async (file: string, expected: JsonRecord): Promise<JsonRecord> => {
	const lock = `${file}.usage-lock`;
	const deadline = Date.now() + 30_000;

	for (;;) {
		try {
			mkdirSync(lock);

			break;
		} catch {
			let age: number;

			try {
				age = Date.now() - statSync(lock).mtimeMs;
			} catch {
				// The holder removed the lock between the two calls, so try to take it again.
				continue;
			}

			if (age > LOCK_STALE_MS) {
				rmSync(lock, { recursive: true, force: true });

				continue;
			}

			if (Date.now() > deadline) {
				throw new Error("another refresh holds the lock");
			}

			// oxlint-disable-next-line no-await-in-loop -- waiting for the lock is the point of this loop.
			await sleep(500);
		}
	}

	try {
		const current = readAuth(file);
		const tokens = recordOf(current["tokens"]);

		if (tokens["access_token"] !== recordOf(expected["tokens"])["access_token"]) {
			return current;
		}

		const response = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_id: CLIENT_ID,
				grant_type: "refresh_token",
				refresh_token: tokens["refresh_token"],
			}),
			signal: AbortSignal.timeout(LIVE_DEADLINE_MS),
		});

		// The body can echo credentials, so only the status is reported.
		if (!response.ok) {
			throw new Error(`token refresh answered HTTP ${String(response.status)}`);
		}

		const fresh = recordOf(await response.json());

		// Only the three tokens are taken from the response, and only as plain token text.
		for (const key of ["id_token", "access_token", "refresh_token"]) {
			const value = fresh[key];

			if (typeof value === "string") {
				// OpenAI has already rotated the refresh token, so saving around a bad one would
				// leave a login that fails silently at its next refresh.
				if (!/^[\w.~+/=-]+$/u.test(value)) {
					throw new Error("token refresh answered an unexpected token");
				}

				tokens[key] = value;
			}
		}

		current["tokens"] = tokens;
		current["last_refresh"] = new Date().toISOString();

		// The Codex CLI does not take this lock, so a login or refresh it made during the request is
		// found by reading the file again, and kept: the file is written only if it still holds the
		// login this refresh started from.
		const latest = readAuth(file);
		const before = recordOf(expected["tokens"]);
		const now = recordOf(latest["tokens"]);

		if (
			(["access_token", "refresh_token", "account_id"] as const).some(
				(key) => now[key] !== before[key],
			)
		) {
			return latest;
		}

		const temporary = `${file}.usage-${String(process.pid)}`;

		try {
			writeFileSync(temporary, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
			renameSync(temporary, file);
		} finally {
			rmSync(temporary, { force: true });
		}

		return current;
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
};

const askUsage = (tokens: JsonRecord) =>
	fetch(USAGE_URL, {
		headers: {
			Authorization: `Bearer ${textOf(tokens["access_token"])}`,
			"ChatGPT-Account-Id": textOf(tokens["account_id"]),
			"User-Agent": "codex-cli",
			Accept: "application/json",
		},
		signal: AbortSignal.timeout(LIVE_DEADLINE_MS),
	});

/**
 * OpenAI's own usage report for the Codex login in `auth.json`, the one the Codex CLI's `/status`
 * and the usage page show. Rollouts only change when Codex is used, so an idle host would otherwise
 * report figures hours old. Returns null, after saying why, when there is no login or no answer.
 */
const usageReport = async (): Promise<JsonRecord | null> => {
	const file = path.join(codexHome(), "auth.json");

	try {
		let auth = readAuth(file);

		if (typeof recordOf(auth["tokens"])["access_token"] !== "string") {
			console.error("codex-usage: no ChatGPT login in auth.json");

			return null;
		}

		if (needsRefresh(auth)) {
			auth = await refreshAuth(file, auth);
		}

		let response = await askUsage(recordOf(auth["tokens"]));

		if (response.status === 401) {
			auth = await refreshAuth(file, auth);
			response = await askUsage(recordOf(auth["tokens"]));
		}

		if (!response.ok) {
			console.error(`codex-usage: usage read answered HTTP ${String(response.status)}`);

			return null;
		}

		return recordOf(await response.json());
	} catch (error) {
		console.error(
			`codex-usage: live read unavailable (${error instanceof Error ? error.message : "error"})`,
		);

		return null;
	}
};

/** A window as the usage report gives it, in the rollout's shape, or null for an unreported one. */
const rolloutWindow = (value: unknown): JsonRecord | null => {
	if (!isRecord(value)) {
		return null;
	}

	const seconds = numberOrNull(value["limit_window_seconds"]);
	const remaining = numberOrNull(value["remaining_percent"]);

	return {
		used_percent:
			numberOrNull(value["used_percent"]) ?? (remaining === null ? null : 100 - remaining),
		window_minutes: seconds === null ? numberOrNull(value["window_minutes"]) : seconds / 60,
		resets_at: numberOrNull(value["reset_at"]) ?? numberOrNull(value["resets_at"]),
	};
};

/** An object that reports a window: a used or remaining share and a reset or a length. */
const isWindow = (value: unknown): value is JsonRecord =>
	isRecord(value) &&
	("used_percent" in value || "remaining_percent" in value) &&
	("reset_at" in value || "resets_at" in value || "limit_window_seconds" in value);

/** The name OpenAI gives the limit an object belongs to, when it gives one. */
const limitName = (value: JsonRecord): string | null => {
	for (const key of ["limit_name", "metered_feature", "title", "id", "name"]) {
		if (typeof value[key] === "string" && value[key] !== "") {
			return value[key];
		}
	}

	return null;
};

/**
 * Every window anywhere in the usage report, each with the path that names it, such as
 * `rate_limit.primary_window` or
 * `additional_rate_limits.GPT-5.3-Codex-Spark.rate_limit.primary_window`. Searching the whole
 * report keeps windows OpenAI adds, such as the shared ChatGPT and Codex allowance due in December
 * 2026, without a change here.
 */
const allWindows = (report: JsonRecord): JsonRecord[] => {
	const found: JsonRecord[] = [];
	const visit = (value: unknown, at: string) => {
		if (Array.isArray(value)) {
			value.forEach((item, index) => {
				visit(item, `${at}.${(isRecord(item) ? limitName(item) : null) ?? String(index)}`);
			});
		} else if (isWindow(value)) {
			const window = rolloutWindow(value) ?? {};

			found.push({
				id: at,
				used_percent: window["used_percent"],
				window_minutes: window["window_minutes"],
				resets_at: window["resets_at"],
			});
		} else if (isRecord(value)) {
			for (const [key, item] of Object.entries(value)) {
				visit(item, at === "" ? key : `${at}.${key}`);
			}
		}
	};

	visit(report, "");

	return found;
};

/** Windows that limit a model, code review or spending, rather than the whole account. */
const NOT_ACCOUNT = /^(?:additional_rate_limits|code_review_rate_limit|spend_control)\b/u;

/**
 * Without the main `rate_limit`, such as when OpenAI reports a new shared allowance under another
 * key, the account's first 5-hour-or-shorter and first day-or-longer windows stand in for it. A
 * window of unknown length, or one that limits only a model or spending, never does.
 */
const accountWindows = (windows: JsonRecord[]) => {
	const account = windows.filter(
		(window) =>
			!NOT_ACCOUNT.test(String(window["id"])) && numberOrNull(window["window_minutes"]) !== null,
	);
	const long = (window: JsonRecord) => (numberOrNull(window["window_minutes"]) ?? 0) >= DAY_MINUTES;

	return {
		primary: account.find((window) => !long(window)) ?? null,
		secondary: account.find(long) ?? null,
	};
};

/** The usage report in the rollout's shape, plus every window it reports. */
const liveRateLimits = async (): Promise<JsonRecord | null> => {
	const report = await usageReport();

	if (report === null) {
		return null;
	}

	const limit = recordOf(report["rate_limit"]);
	const windows = allWindows(report);
	const credits = recordOf(report["credits"]);
	const reached = report["rate_limit_reached_type"];
	const resets = recordOf(report["rate_limit_reset_credits"]);

	return {
		...(isRecord(report["rate_limit"])
			? {
					primary: rolloutWindow(limit["primary_window"]),
					secondary: rolloutWindow(limit["secondary_window"]),
				}
			: accountWindows(windows)),
		credits: { balance: credits["balance"], has_credits: credits["has_credits"] },
		plan_type: report["plan_type"],
		rate_limit_reached_type: isRecord(reached)
			? (reached["type"] ?? "rate_limit_reached")
			: (reached ?? null),
		allowed: typeof limit["allowed"] === "boolean" ? limit["allowed"] : null,
		reset_credits: numberOrNull(resets["available_count"]),
		windows,
	};
};

const currentRateLimits = async (liveOnly = false): Promise<Reading | null> => {
	const limits = await liveRateLimits();

	if (limits !== null) {
		return { limits, observedAt: nowSeconds(), source: "live" };
	}

	if (liveOnly) {
		return null;
	}

	console.error("codex-usage: live read failed; using rollouts");

	return rolloutRateLimits();
};

/**
 * The 5-hour and weekly windows, told apart by length: some plans report the weekly window as
 * `primary` with no `secondary`. Rollouts from older Codex CLIs give no length, and then the slot
 * decides, `primary` being the 5-hour window.
 */
const windowsOf = (limits: JsonRecord): { short: JsonRecord; week: JsonRecord } => {
	const windows = { short: {}, week: {} };

	for (const [slot, window] of [
		["short", limits["primary"]],
		["week", limits["secondary"]],
	] as const) {
		if (isRecord(window)) {
			const minutes = numberOrNull(window["window_minutes"]);

			windows[minutes === null ? slot : minutes >= DAY_MINUTES ? "week" : "short"] = window;
		}
	}

	return windows;
};

/** Every window the limits hold; a rollout holds only its two slots. */
const windowList = (limits: JsonRecord): JsonRecord[] =>
	Array.isArray(limits["windows"])
		? limits["windows"].filter(isRecord)
		: (["primary", "secondary"] as const).flatMap((slot) => {
				const window = limits[slot];

				return isRecord(window) ? [{ id: slot, ...window }] : [];
			});

/** A reset in whole epoch seconds. Codex gives 0 for a window with none. */
const resetOf = (window: JsonRecord): number | null => {
	const resetsAt = numberOrNull(window["resets_at"]);

	return resetsAt === null || resetsAt === 0 ? null : Math.trunc(resetsAt);
};

/**
 * The snapshot Astrolabe's `CODEX_USAGE_PATH` holds (apps/astrolabe/src/lib/server/dossier.ts reads
 * it). A window OpenAI has not reported has a null `_pct` and `_resets_at`.
 */
export const snapshot = async (liveOnly = false): Promise<JsonRecord> => {
	const reading = await currentRateLimits(liveOnly);
	const scrapedAt = Math.trunc(nowSeconds());

	if (reading === null) {
		return {
			five_hour_pct: null,
			five_hour_resets_at: null,
			seven_day_pct: null,
			seven_day_resets_at: null,
			plan: null,
			scraped_at: scrapedAt,
			snapshot_age_sec: null,
			awaiting: true,
			source: null,
			windows: [],
		};
	}

	const { limits, observedAt, source } = reading;
	const { short, week } = windowsOf(limits);
	const credits = recordOf(limits["credits"]);

	return {
		five_hour_pct: numberOrNull(short["used_percent"]),
		five_hour_resets_at: resetOf(short),
		seven_day_pct: numberOrNull(week["used_percent"]),
		seven_day_resets_at: resetOf(week),
		plan: limits["plan_type"] ?? null,
		scraped_at: scrapedAt,
		snapshot_age_sec: Math.max(0, Math.trunc(scrapedAt - observedAt)),
		awaiting: false,
		credits_balance: numberOrNull(credits["balance"]),
		// OpenAI's own word that credits are carrying requests past a full window.
		has_credits: credits["has_credits"] ?? null,
		// Set only when a limit has stopped requests; at 100% with credits it stays null.
		rate_limit_reached_type: limits["rate_limit_reached_type"] ?? null,
		source,
		// Every window reported, the two above included, each with its reset in epoch seconds.
		windows: windowList(limits).map((window) => ({
			id: window["id"],
			used_pct: numberOrNull(window["used_percent"]),
			window_minutes: numberOrNull(window["window_minutes"]),
			resets_at: resetOf(window),
		})),
		allowed: limits["allowed"] ?? null,
		reset_credits: limits["reset_credits"] ?? null,
	};
};

/** Prints the summary for a person. Returns the exit code: 3 when a limit has stopped requests. */
const report = async (): Promise<number> => {
	const reading = await currentRateLimits();

	if (reading === null) {
		console.log("codex usage: no rate-limit data yet (make a codex call first)");

		return 0;
	}

	const { limits, observedAt } = reading;
	const { short, week } = windowsOf(limits);
	const used = (window: JsonRecord) => String(numberOrNull(window["used_percent"]) ?? "?");
	const reset = (window: JsonRecord) => {
		const resetsAt = resetOf(window);

		return resetsAt === null ? "?" : formatDuration((resetsAt - nowSeconds()) * 1000);
	};

	const age = String(Math.max(0, Math.trunc(nowSeconds() - observedAt)));
	const plan = typeof limits["plan_type"] === "string" ? limits["plan_type"] : "?";

	console.log(`Codex usage (plan: ${plan}; ${reading.source} snapshot ${age}s ago):`);
	console.log(`  5-hour window : ${used(short)}% used   (resets in ${reset(short)})`);
	console.log(`  weekly window : ${used(week)}% used   (resets in ${reset(week)})`);

	for (const window of windowList(limits)) {
		console.log(`  ${String(window["id"])} : ${used(window)}% used   (resets in ${reset(window)})`);
	}

	if (typeof limits["rate_limit_reached_type"] === "string") {
		console.log(`  ⚠ LIMIT REACHED: ${limits["rate_limit_reached_type"]}`);

		return 3;
	}

	const highest = Math.max(
		numberOrNull(short["used_percent"]) ?? 0,
		numberOrNull(week["used_percent"]) ?? 0,
	);

	if (highest >= 90) {
		console.log(`  ⚠ near limit (${String(highest)}%) — back off`);
	}

	return 0;
};

if (import.meta.main) {
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify(await snapshot(process.argv.includes("--live-only"))));
	} else {
		process.exitCode = await report();
	}
}
