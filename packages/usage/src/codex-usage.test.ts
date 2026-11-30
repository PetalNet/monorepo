import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished } from "vitest";

const run = promisify(execFile);

const host = () => {
	const home = mkdtempSync(path.join(tmpdir(), "codex-usage-"));

	onTestFinished(() => {
		rmSync(home, { recursive: true });
	});

	return home;
};

/** A JWT whose only claim that matters here is its expiry, `seconds` from now. */
const jwt = (seconds: number, tag: string) =>
	[
		"e30",
		Buffer.from(JSON.stringify({ exp: Math.trunc(Date.now() / 1000) + seconds, tag })).toString(
			"base64url",
		),
		"sig",
	].join(".");

const login = (home: string, accessToken: string) => {
	mkdirSync(path.join(home, ".codex"), { recursive: true });

	writeFileSync(
		path.join(home, ".codex", "auth.json"),
		JSON.stringify({
			auth_mode: "chatgpt",
			tokens: {
				id_token: "id-old",
				access_token: accessToken,
				refresh_token: "refresh-old",
				account_id: "acct-1",
			},
			last_refresh: new Date().toISOString(),
		}),
	);
};

interface Seen {
	path: string;
	authorization: string | undefined;
	account: string | undefined;
	body: string;
}

/** A local stand-in for chatgpt.com and auth.openai.com that answers each path with `answers`. */
const openai = async (answers: Record<string, unknown>, onRequest?: (url: string) => void) => {
	const seen: Seen[] = [];
	const answer = (request: IncomingMessage, response: ServerResponse, body: string) => {
		const url = request.url ?? "";

		seen.push({
			path: url,
			authorization: request.headers.authorization,
			account: request.headers["chatgpt-account-id"]?.toString(),
			body,
		});

		onRequest?.(url);

		const reply = answers[url];

		response.writeHead(reply === undefined ? 404 : 200, { "Content-Type": "application/json" });
		response.end(JSON.stringify(reply ?? {}));
	};

	const server = createServer((request, response) => {
		let body = "";

		request.on("data", (chunk) => {
			body += String(chunk);
		});

		request.on("end", () => {
			answer(request, response, body);
		});
	});

	server.listen(0, "127.0.0.1");

	await new Promise((resolve) => {
		server.once("listening", resolve);
	});

	onTestFinished(() => {
		server.close();
	});

	const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
	// The reader's OpenAI hosts are fixed, so a preload sends those two hosts to this server instead.
	const preload = path.join(host(), "openai-here.mjs");

	writeFileSync(
		preload,
		`const real = globalThis.fetch;
globalThis.fetch = (input, init) =>
	real(String(input).replace(/^https:\\/\\/(?:chatgpt\\.com|auth\\.openai\\.com)\\//u, ${JSON.stringify(`${base}/`)}), init);
`,
	);

	return { seen, env: { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` } };
};

const usage = async (home: string, env: Record<string, string>, args = ["--json"]) => {
	const result = await run(
		process.execPath,
		[path.join(import.meta.dirname, "codex-usage.ts"), ...args],
		{
			env: { PATH: process.env["PATH"] ?? "", HOME: home, ...env },
			encoding: "utf8",
			timeout: 60_000,
		},
	).catch((error: unknown) => error as { stdout: string; stderr: string; code: number });

	return { stdout: result.stdout, stderr: result.stderr };
};

// Each test starts Node once more, which a loaded runner takes seconds over.
describe("codex-usage", { timeout: 30_000 }, () => {
	it("reads every window OpenAI's usage report holds, with the login's token and account", async () => {
		const home = host();
		const token = jwt(3600, "live");

		login(home, token);

		const { seen, env } = await openai({
			"/backend-api/wham/usage": {
				plan_type: "plus",
				rate_limit: {
					allowed: true,
					limit_reached: false,
					// A plan can give the weekly window as `primary` and the 5-hour one as `secondary`.
					primary_window: {
						used_percent: 42,
						limit_window_seconds: 604_800,
						reset_at: 1_796_161_756,
					},
					secondary_window: {
						used_percent: 7,
						limit_window_seconds: 18_000,
						reset_at: 1_796_080_000,
					},
				},
				additional_rate_limits: [
					{
						limit_name: "GPT-5.3-Codex-Spark",
						metered_feature: "codex_bengalfox",
						rate_limit: {
							primary_window: {
								used_percent: 90,
								limit_window_seconds: 18_000,
								reset_at: 1_796_070_000,
							},
						},
					},
				],
				credits: { has_credits: true, balance: "12.5" },
				rate_limit_reached_type: null,
				rate_limit_reset_credits: { available_count: 2 },
			},
		});
		const { stdout } = await usage(home, env);

		expect(JSON.parse(stdout)).toMatchObject({
			five_hour_pct: 7,
			five_hour_resets_at: 1_796_080_000,
			seven_day_pct: 42,
			seven_day_resets_at: 1_796_161_756,
			plan: "plus",
			awaiting: false,
			source: "live",
			credits_balance: 12.5,
			has_credits: true,
			rate_limit_reached_type: null,
			allowed: true,
			reset_credits: 2,
			windows: [
				{
					id: "rate_limit.primary_window",
					used_pct: 42,
					window_minutes: 10_080,
					resets_at: 1_796_161_756,
				},
				{
					id: "rate_limit.secondary_window",
					used_pct: 7,
					window_minutes: 300,
					resets_at: 1_796_080_000,
				},
				{
					id: "additional_rate_limits.GPT-5.3-Codex-Spark.rate_limit.primary_window",
					used_pct: 90,
					window_minutes: 300,
					resets_at: 1_796_070_000,
				},
			],
		});

		expect(seen).toEqual([
			expect.objectContaining({
				path: "/backend-api/wham/usage",
				authorization: `Bearer ${token}`,
				account: "acct-1",
			}),
		]);

		expect(stdout).not.toContain(token);
	});

	it("keeps windows in a report shape it has not seen, such as a shared allowance", async () => {
		const home = host();

		login(home, jwt(3600, "live"));

		const { env } = await openai({
			"/backend-api/wham/usage": {
				plan_type: "pro",
				shared_allowance: {
					five_hour: {
						remaining_percent: 70,
						limit_window_seconds: 18_000,
						reset_at: 1_796_080_000,
					},
					weekly: { remaining_percent: 25, limit_window_seconds: 604_800, reset_at: 1_796_161_756 },
				},
				rate_limit_reached_type: { type: "rate_limit_reached" },
			},
		});
		const { stdout } = await usage(home, env);

		expect(JSON.parse(stdout)).toMatchObject({
			five_hour_pct: 30,
			seven_day_pct: 75,
			rate_limit_reached_type: "rate_limit_reached",
			windows: [
				expect.objectContaining({ id: "shared_allowance.five_hour", used_pct: 30 }),
				expect.objectContaining({ id: "shared_allowance.weekly", used_pct: 75 }),
			],
		});
	});

	it("refreshes an expiring login as the Codex CLI does and saves the rotated tokens", async () => {
		const home = host();
		const fresh = jwt(3600, "fresh");

		login(home, jwt(60, "expiring"));

		const { seen, env } = await openai({
			"/oauth/token": { access_token: fresh, refresh_token: "refresh-new", id_token: "id-new" },
			"/backend-api/wham/usage": {
				plan_type: "plus",
				rate_limit: {
					primary_window: {
						used_percent: 5,
						limit_window_seconds: 18_000,
						reset_at: 1_796_080_000,
					},
				},
			},
		});
		const { stdout } = await usage(home, env);

		expect(JSON.parse(stdout)).toMatchObject({ five_hour_pct: 5, source: "live" });

		expect(seen.map((request) => request.path)).toEqual([
			"/oauth/token",
			"/backend-api/wham/usage",
		]);

		expect(JSON.parse(seen[0]?.body ?? "")).toMatchObject({
			grant_type: "refresh_token",
			refresh_token: "refresh-old",
			client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
		});

		expect(seen[1]?.authorization).toBe(`Bearer ${fresh}`);

		expect(JSON.parse(readFileSync(path.join(home, ".codex", "auth.json"), "utf8"))).toMatchObject({
			auth_mode: "chatgpt",
			tokens: {
				access_token: fresh,
				refresh_token: "refresh-new",
				id_token: "id-new",
				account_id: "acct-1",
			},
		});

		expect(stdout).not.toContain(fresh);
	});

	it("keeps a login another process saved while its own refresh was in flight", async () => {
		const home = host();
		const auth = path.join(home, ".codex", "auth.json");
		const theirs = jwt(3600, "theirs");

		login(home, jwt(60, "expiring"));

		const { env } = await openai(
			{
				"/oauth/token": { access_token: jwt(3600, "ours"), refresh_token: "refresh-ours" },
				"/backend-api/wham/usage": { plan_type: "plus", rate_limit: null },
			},
			(url) => {
				// A Codex CLI refreshes the same login while this request is answered.
				if (url === "/oauth/token") {
					const saved = JSON.parse(readFileSync(auth, "utf8")) as {
						tokens: Record<string, string>;
					};

					saved.tokens["access_token"] = theirs;
					saved.tokens["refresh_token"] = "refresh-theirs";
					writeFileSync(auth, JSON.stringify(saved));
				}
			},
		);

		await usage(home, env);

		expect(JSON.parse(readFileSync(auth, "utf8"))).toMatchObject({
			tokens: { access_token: theirs, refresh_token: "refresh-theirs" },
		});
	});

	it("leaves the 5-hour and weekly fields empty when the report has no main limit", async () => {
		const home = host();

		login(home, jwt(3600, "live"));

		const { env } = await openai({
			"/backend-api/wham/usage": {
				plan_type: "plus",
				rate_limit: null,
				spend_control: {
					individual_limit: {
						used_percent: 90,
						limit_window_seconds: 604_800,
						reset_at: 1_796_161_756,
					},
				},
				additional_rate_limits: [
					{
						limit_name: "Spark",
						rate_limit: {
							primary_window: {
								used_percent: 50,
								limit_window_seconds: 18_000,
								reset_at: 1_796_080_000,
							},
						},
					},
				],
			},
		});
		const { stdout } = await usage(home, env);
		const snapshot = JSON.parse(stdout) as { windows: unknown[] };

		// A model's limit or a spend cap must not stand in for the account's own windows.
		expect(snapshot).toMatchObject({ five_hour_pct: null, seven_day_pct: null });
		expect(snapshot.windows).toHaveLength(2);
	});

	it("exits 3 and names the limit when one has stopped requests", async () => {
		const home = host();

		login(home, jwt(3600, "live"));

		const { env } = await openai({
			"/backend-api/wham/usage": {
				plan_type: "prolite",
				rate_limit: {
					allowed: false,
					primary_window: {
						used_percent: 100,
						limit_window_seconds: 604_800,
						reset_at: 1_796_161_756,
					},
				},
				rate_limit_reached_type: { type: "rate_limit_reached" },
			},
		});
		const result = await run(process.execPath, [path.join(import.meta.dirname, "codex-usage.ts")], {
			env: { PATH: process.env["PATH"] ?? "", HOME: home, ...env },
			encoding: "utf8",
		}).then(
			() => ({ code: 0, stdout: "" }),
			(error: unknown) => error as { code: number; stdout: string },
		);

		expect(result.code).toBe(3);
		expect(result.stdout).toContain("weekly window : 100% used");
		expect(result.stdout).toContain("LIMIT REACHED: rate_limit_reached");
	});

	it("falls back to the last limits in the newest rollout that records any, and says so", async () => {
		const home = host();
		const sessions = path.join(home, ".codex", "sessions", "2026", "11", "20");
		const now = Date.now() / 1000;
		const rollout = (name: string, ageSeconds: number, lines: unknown[]) => {
			const file = path.join(sessions, name);

			writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
			utimesSync(file, now - ageSeconds, now - ageSeconds);
		};

		mkdirSync(sessions, { recursive: true });
		rollout("newest.jsonl", 10, [{ payload: { text: "a turn that records no limits" } }]);

		rollout("hour-old.jsonl", 3600, [
			{ payload: { rate_limits: { primary: { used_percent: 1, window_minutes: 300 } } } },
			{
				payload: [
					{ rate_limits: { primary: { used_percent: 2, window_minutes: 300 } } },
					{
						info: {
							rate_limits: {
								primary: { used_percent: 95.5, window_minutes: 300, resets_at: 1_795_000_000.7 },
								secondary: { used_percent: 40, window_minutes: 10_080, resets_at: 1_795_500_000 },
								credits: { balance: "0", has_credits: false },
								plan_type: "plus",
							},
						},
					},
				],
			},
		]);

		rollout("older.jsonl", 7200, [
			{ rate_limits: { primary: { used_percent: 77, window_minutes: 300 } } },
		]);

		// No auth.json, so there is no live read.
		const { stdout, stderr } = await usage(home, {});
		const snapshot: unknown = JSON.parse(stdout);

		expect(snapshot).toMatchObject({
			five_hour_pct: 95.5,
			five_hour_resets_at: 1_795_000_000,
			seven_day_pct: 40,
			seven_day_resets_at: 1_795_500_000,
			plan: "plus",
			awaiting: false,
			source: "rollout",
			credits_balance: 0,
			has_credits: false,
			rate_limit_reached_type: null,
		});

		// The figures are as old as the rollout that holds them, not as new as the newest rollout.
		expect(snapshot).toHaveProperty("snapshot_age_sec", expect.closeTo(3600, -2));
		expect(stderr).toContain("using rollouts");
	});

	it("takes an older rollout's unsized windows by slot: primary 5-hour, secondary weekly", async () => {
		const home = host();
		const sessions = path.join(home, ".codex", "sessions");

		mkdirSync(sessions, { recursive: true });

		writeFileSync(
			path.join(sessions, "rollout.jsonl"),
			JSON.stringify({
				rate_limits: { primary: { used_percent: 17 }, secondary: { used_percent: 63 } },
			}),
		);

		const { stdout } = await usage(home, {});

		expect(JSON.parse(stdout)).toMatchObject({ five_hour_pct: 17, seven_day_pct: 63 });
	});
});
