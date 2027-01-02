import * as Sentry from "@sentry/sveltekit";
import type { Breadcrumb, ErrorEvent } from "@sentry/sveltekit";
import type { RequestEvent } from "@sveltejs/kit";
import { afterEach, describe, expect, it } from "vitest";

import { sentryOptions } from "../src/lib/telemetry.ts";

const PLANTED = {
	bearer: "PLANTED_BEARER_TOKEN_1234",
	basic: "cGxhbnRlZDpwbGFudGVkX3NlY3JldA==",
	cookie: "PLANTED_COOKIE_VALUE",
	proxySecret: "PLANTED_PROXY_SECRET",
	forwardedFor: "203.0.113.42",
	cfIp: "198.51.100.77",
	oauthCode: "PLANTED_OAUTH_CODE",
	oauthState: "PLANTED_OAUTH_STATE",
	accessToken: "PLANTED_ACCESS_TOKEN",
	sessionParam: "PLANTED_SESSION_PARAM",
	gho: "gho_PlantedOAuthToken1234567890",
	ghp: "ghp_PlantedPersonalToken123456",
	ghu: "ghu_PlantedUserToken1234567890",
	ghs: "ghs_PlantedServerToken12345678",
	pat: "github_pat_11ABCDEFG_PlantedFineGrainedToken123",
	fragment: "PLANTED_HASH_SECRET",
} as const;

afterEach(async () => {
	await Sentry.close(2000);
});

describe("sentryOptions", () => {
	it("stays disabled when DSN is unset or empty", () => {
		const unset = sentryOptions({ dsn: undefined, environment: undefined });
		const empty = sentryOptions({ dsn: "", environment: "" });

		expect(unset.enabled).toBe(false);
		expect(unset.dsn).toBeUndefined();
		expect(unset.environment).toBe("production");
		expect(unset.sendDefaultPii).toBe(false);
		expect(unset.tracesSampleRate).toBe(0);

		expect(empty.enabled).toBe(false);
	});

	it("scrubs sensitive headers, cookies, query strings, tokens, breadcrumbs, extra, and contexts", () => {
		const { beforeBreadcrumb, beforeSend } = sentryOptions({
			dsn: "https://public@glitchtip.example.com/1",
			environment: "test",
		});

		const rawCrumb: Breadcrumb = {
			category: "fetch",
			message: `Authorization: Bearer ${PLANTED.bearer} token=${PLANTED.gho}`,
			data: {
				method: "GET",
				status_code: 401,
				url: `https://inbox.example.com/api/auth/callback/github?code=${PLANTED.oauthCode}&state=${PLANTED.oauthState}&tab=unread#${PLANTED.fragment}`,
				from: `/api/auth/callback/github?token=${PLANTED.accessToken}&session=${PLANTED.sessionParam}`,
				to: `/?access_token=${PLANTED.accessToken}&view=1`,
				"url.query": `?code=${PLANTED.oauthCode}&state=${PLANTED.oauthState}&page=2`,
				"url.fragment": PLANTED.fragment,
				headers: {
					authorization: `Bearer ${PLANTED.bearer}`,
					"x-forwarded-for": PLANTED.forwardedFor,
					"user-agent": "inbox-test",
				},
				note: `failed with ${PLANTED.ghp} and ${PLANTED.pat}`,
			},
		};

		const cleanCrumb = beforeBreadcrumb(rawCrumb);
		const crumbJson = JSON.stringify(cleanCrumb);

		expect(crumbJson).not.toContain(PLANTED.bearer);
		expect(crumbJson).not.toContain(PLANTED.gho);
		expect(crumbJson).not.toContain(PLANTED.ghp);
		expect(crumbJson).not.toContain(PLANTED.pat);
		expect(crumbJson).not.toContain(PLANTED.oauthCode);
		expect(crumbJson).not.toContain(PLANTED.oauthState);
		expect(crumbJson).not.toContain(PLANTED.accessToken);
		expect(crumbJson).not.toContain(PLANTED.sessionParam);
		expect(crumbJson).not.toContain(PLANTED.forwardedFor);
		expect(crumbJson).not.toContain(PLANTED.fragment);
		expect(cleanCrumb.data?.status_code).toBe(401);
		expect(cleanCrumb.data?.url).toContain("tab=unread");
		expect(cleanCrumb.data?.["url.query"]).toContain("page=2");
		expect(cleanCrumb.data?.["url.fragment"]).toBeUndefined();

		const circular: Record<string, unknown> = {
			secretToken: PLANTED.ghu,
			safe: `ok ${PLANTED.ghs}`,
		};

		circular.self = circular;

		const rawEvent: ErrorEvent = {
			type: undefined,
			message: `Failed calling https://inbox.example.com/api/auth/callback/github?code=${PLANTED.oauthCode}&state=${PLANTED.oauthState} with Bearer ${PLANTED.bearer}`,
			user: { id: "1", email: "user@example.com", ip_address: PLANTED.forwardedFor },
			exception: {
				values: [
					{
						type: "AuthError",
						value: `Rejected ${PLANTED.gho} ${PLANTED.ghp} ${PLANTED.ghu} ${PLANTED.ghs} ${PLANTED.pat} Bearer ${PLANTED.bearer} Basic ${PLANTED.basic}`,
					},
				],
			},
			request: {
				method: "GET",
				url: `https://inbox.example.com/api/auth/callback/github?code=${PLANTED.oauthCode}&state=${PLANTED.oauthState}&tab=all#${PLANTED.fragment}`,
				query_string: `code=${PLANTED.oauthCode}&access_token=${PLANTED.accessToken}&session=${PLANTED.sessionParam}&tab=all`,
				cookies: { session: PLANTED.cookie },
				data: { secret: PLANTED.gho },
				headers: {
					Authorization: `Bearer ${PLANTED.bearer}`,
					"Proxy-Authorization": `Basic ${PLANTED.basic}`,
					Cookie: `session=${PLANTED.cookie}`,
					"Set-Cookie": `session=${PLANTED.cookie}`,
					"X-Forwarded-For": PLANTED.forwardedFor,
					"X-Forwarded-Proto": "https",
					"X-Auth-Request-User": "eli",
					"CF-Connecting-IP": PLANTED.cfIp,
					Referer: `https://inbox.example.com/api/auth/callback/github?code=${PLANTED.oauthCode}&view=1`,
					"User-Agent": "inbox-test",
				},
			},
			breadcrumbs: [rawCrumb],
			extra: {
				token: PLANTED.gho,
				nested: circular,
				info: `pat=${PLANTED.pat}`,
			},
			contexts: {
				github: {
					authorization: `Bearer ${PLANTED.bearer}`,
					detail: `token ${PLANTED.ghu}`,
					status_code: 502,
				},
			},
			tags: {
				operation: "inbox.list",
				token: PLANTED.ghp,
				detail: `Bearer ${PLANTED.bearer}`,
			},
		};

		const cleanEvent = beforeSend(rawEvent);
		const eventJson = JSON.stringify(cleanEvent);

		for (const [label, secret] of Object.entries(PLANTED)) {
			expect(eventJson, `planted ${label} leaked`).not.toContain(secret);
		}

		expect(cleanEvent.user).toBeUndefined();
		expect(cleanEvent.request?.cookies).toBeUndefined();
		expect(cleanEvent.request?.data).toBeUndefined();

		expect(cleanEvent.request?.headers).toEqual({
			Referer: "https://inbox.example.com/api/auth/callback/github?code=%5Bredacted%5D&view=1",
			"User-Agent": "inbox-test",
		});

		expect(cleanEvent.request?.url).toContain("tab=all");
		expect(cleanEvent.request?.query_string).toContain("tab=all");
		expect(cleanEvent.contexts?.github?.status_code).toBe(502);
		expect(cleanEvent.tags?.operation).toBe("inbox.list");
		expect(cleanEvent.tags?.token).toBe("[redacted]");
	});

	it("prevents planted credentials from reaching the real Sentry transport", async () => {
		const capture = async (options: Sentry.NodeOptions) => {
			const bodies: string[] = [];

			for (const scope of [
				Sentry.getGlobalScope(),
				Sentry.getIsolationScope(),
				Sentry.getCurrentScope(),
			]) {
				scope.clearBreadcrumbs();
			}

			Sentry.init({
				...options,
				dsn: "http://public@127.0.0.1:1/1",
				enabled: true,
				transport: (transportOptions: Parameters<typeof Sentry.createTransport>[0]) =>
					Sentry.createTransport(transportOptions, (request) => {
						bodies.push(
							typeof request.body === "string"
								? request.body
								: new TextDecoder().decode(request.body),
						);

						return Promise.resolve({ statusCode: 200 });
					}),
			});

			const url = `http://inbox.test/api/auth/callback/github?code=${PLANTED.oauthCode}&state=${PLANTED.oauthState}&tab=all`;
			const request = new Request(url, {
				headers: {
					authorization: `Bearer ${PLANTED.bearer}`,
					"proxy-authorization": `Basic ${PLANTED.basic}`,
					cookie: `session=${PLANTED.cookie}`,
					"x-forwarded-for": PLANTED.forwardedFor,
					"x-auth-request-email": "eli@example.com",
					"user-agent": "telemetry-test",
				},
			});
			const event = {
				request,
				url: new URL(url),
				route: { id: "/api/auth/[...path]" },
				params: {},
				locals: { user: null },
				cookies: { get: () => undefined, getAll: () => [] },
				getClientAddress: () => "127.0.0.1",
				isDataRequest: false,
				isSubRequest: false,
				platform: undefined,
				setHeaders: () => undefined,
			} as unknown as RequestEvent;

			Sentry.addBreadcrumb({
				category: "fetch",
				data: {
					url,
					method: "GET",
					"url.query": `?token=${PLANTED.accessToken}`,
				},
			});

			await expect(
				Sentry.sentryHandle()({
					event,
					resolve: () => {
						throw new Error(`GitHub rejected ${PLANTED.gho} and Bearer ${PLANTED.bearer}`);
					},
				}),
			).rejects.toThrow();

			await Sentry.flush(2000);
			await Sentry.close(2000);

			const events = bodies
				.flatMap((body) => body.split("\n"))
				.flatMap((line) => {
					try {
						return [JSON.parse(line) as Record<string, unknown>];
					} catch {
						return [];
					}
				})
				.filter((item) => "exception" in item);

			expect(events).toHaveLength(1);

			return events[0];
		};

		const controlJson = JSON.stringify(await capture({ tracesSampleRate: 0 }));

		expect(controlJson).toContain(PLANTED.oauthCode);
		expect(controlJson).toContain(PLANTED.gho);
		expect(controlJson).toContain(PLANTED.bearer);

		const scrubbed = await capture(sentryOptions({ dsn: "unused", environment: "test" }));
		const scrubbedJson = JSON.stringify(scrubbed);

		expect(scrubbedJson).not.toContain(PLANTED.oauthCode);
		expect(scrubbedJson).not.toContain(PLANTED.oauthState);
		expect(scrubbedJson).not.toContain(PLANTED.accessToken);
		expect(scrubbedJson).not.toContain(PLANTED.gho);
		expect(scrubbedJson).not.toContain(PLANTED.bearer);
		expect(scrubbedJson).not.toContain(PLANTED.basic);
		expect(scrubbedJson).not.toContain(PLANTED.cookie);
		expect(scrubbedJson).not.toContain(PLANTED.forwardedFor);
		expect(scrubbedJson).not.toContain("eli@example.com");
		expect(scrubbedJson).toContain("tab=all");
		expect(scrubbedJson).toContain("telemetry-test");
	});
});
