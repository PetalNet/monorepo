import * as PgClient from "@effect/sql-pg/PgClient";
import type { RequestEvent } from "@sveltejs/kit";
import { makeSignature } from "better-auth/crypto";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type ActorAuthority, ActorAuthorityLayer } from "../src/lib/server/actors/authority";
import { GroveAuth, GroveAuthLayer, GroveBetterAuthLayer } from "../src/lib/server/auth";
import { BetterAuth, BetterAuthInitializationError } from "../src/lib/server/better-auth";
import { GROVE_OIDC_PROVIDER_ID } from "../src/lib/server/oidc";
import { startGrovePostgres, stopGrovePostgres } from "./postgres";

const issuer = "https://identity.example/realm/grove";
const origin = "https://grove.example";
const owner = { issuer, subject: "provider-owner-1" };
const authConfig = {
	baseUrl: origin,
	secret: "production-composition-secret-at-least-32-characters",
	issuer,
	clientId: "grove-browser",
	clientSecret: "browser-secret",
};
const eventFor = (request: Request) =>
	({
		request,
		url: new URL(request.url),
		locals: { actor: null, session: null, user: null },
		cookies: { set: () => undefined },
	}) as unknown as RequestEvent;

describe("production Grove browser auth composition", () => {
	let runtime: ManagedRuntime.ManagedRuntime<ActorAuthority | PgClient.PgClient, unknown>;
	let browserRuntime: ManagedRuntime.ManagedRuntime<GroveAuth, unknown> | undefined;
	let originalFetch: typeof globalThis.fetch;

	beforeAll(async () => {
		const postgres = await startGrovePostgres();
		const database = PgClient.layer({ url: Redacted.make(postgres.databaseUrl) });
		const actors = ActorAuthorityLayer({ homeOwner: owner }).pipe(Layer.provideMerge(database));

		runtime = ManagedRuntime.make(actors);
		originalFetch = globalThis.fetch;
	}, 60_000);

	afterAll(async () => {
		globalThis.fetch = originalFetch;
		await browserRuntime?.dispose();
		await runtime.dispose();
		await stopGrovePostgres();
	});

	it("blocks direct token sign-in and completes code callback into a durable Person session", async () => {
		const pair = await generateKeyPair("RS256");
		const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "browser-test", alg: "RS256" };
		let expectedNonce = "";
		let includeIssuedAt = true;
		let emailVerified = true;
		let audience: string | string[] = "grove-browser";

		globalThis.fetch = async (input, init) => {
			const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;

			if (url === `${issuer}/.well-known/openid-configuration`) {
				return Response.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					userinfo_endpoint: `${issuer}/userinfo`,
					jwks_uri: `${issuer}/jwks`,
					id_token_signing_alg_values_supported: ["RS256"],
				});
			}

			if (url === `${issuer}/jwks`) {
				return Response.json({ keys: [publicJwk] });
			}

			if (url === `${issuer}/token`) {
				const body = init?.body;

				expect(body).toBeInstanceOf(URLSearchParams);

				if (!(body instanceof URLSearchParams)) {
					throw new TypeError("Expected OAuth form body");
				}

				expect(body.has("code_verifier")).toBe(true);
				const now = Math.floor(Date.now() / 1000);
				const token = new SignJWT({
					email: "operator@example.com",
					email_verified: emailVerified,
					name: "Grove Operator",
					nonce: expectedNonce,
				})
					.setProtectedHeader({ alg: "RS256", kid: "browser-test" })
					.setIssuer(issuer)
					.setAudience(audience)
					.setSubject(owner.subject)
					.setExpirationTime(now + 300);

				if (includeIssuedAt) {
					token.setIssuedAt(now);
				}

				const idToken = await token.sign(pair.privateKey);

				return Response.json({
					access_token: "provider-access-token",
					token_type: "Bearer",
					id_token: idToken,
				});
			}

			throw new Error(`Unexpected OIDC request: ${url}`);
		};

		let activeEvent: RequestEvent;
		const sql = await runtime.runPromise(PgClient.PgClient);

		browserRuntime = ManagedRuntime.make(
			GroveAuthLayer(issuer).pipe(
				Layer.provide(GroveBetterAuthLayer(authConfig, () => activeEvent)),
				Layer.provide(Layer.succeedContext(await runtime.context())),
			),
		);

		const browserAuth = await browserRuntime.runPromise(GroveAuth);

		expect(
			await Effect.runPromise(
				browserAuth.isBrowserAuthRoute("http://grove.example/api/auth/get-session"),
			),
		).toBe(true);

		const beginAuthorization = async (callbackURL = "/") => {
			activeEvent = eventFor(new Request(`${origin}/login`));

			const loginResponse = await Effect.runPromise(
				browserAuth.beginLogin(new Headers(), callbackURL),
			);
			const url = new URL(loginResponse.headers.get("location") ?? "");

			expectedNonce = url.searchParams.get("nonce") ?? "";

			return { loginResponse, url };
		};

		const completeAuthorization = async (loginResponse: Response, url: URL) => {
			const stateCookies = loginResponse.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";", 1)[0])
				.join("; ");
			const callbackRequest = new Request(
				`${origin}/api/auth/callback/${GROVE_OIDC_PROVIDER_ID}?code=authorization-code&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}`,
				{ headers: { cookie: stateCookies } },
			);

			activeEvent = eventFor(callbackRequest);

			return Effect.runPromise(
				browserAuth.dispatch({ event: activeEvent, resolve: () => new Response() }),
			);
		};

		expect(await runtime.runPromise(browserAuth.readiness)).toMatchObject({
			status: "owner-unbound",
		});

		const { loginResponse: login, url: authorizationUrl } =
			await beginAuthorization("/?view=agent");

		expect(login.status).toBe(302);
		expect(authorizationUrl.searchParams.get("response_type")).toBe("code");
		expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
		expect(expectedNonce).not.toBe("");

		const directRequest = new Request(`${origin}/api/auth/sign-in/social`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: GROVE_OIDC_PROVIDER_ID, idToken: { token: "fabricated" } }),
		});

		activeEvent = eventFor(directRequest);

		const direct = await Effect.runPromise(
			browserAuth.dispatch({ event: activeEvent, resolve: () => new Response() }),
		);

		expect(direct.status).toBe(404);

		const callback = await completeAuthorization(login, authorizationUrl);

		expect(callback.headers.get("location")).toBe("/?view=agent");

		const sessionCookies = callback.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";", 1)[0])
			.join("; ");
		const authorityState = () =>
			runtime.runPromise(
				Effect.all(
					{
						actors: sql.unsafe(
							"select id, kind, name, lifecycle, created_at, updated_at from grove_actors order by id",
						),
						people: sql.unsafe(
							"select actor_id, better_auth_user_id from grove_persons order by actor_id",
						),
						identities: sql.unsafe(
							"select actor_id, issuer, subject, use, created_at from grove_external_identities order by actor_id, issuer, subject",
						),
						hosts: sql.unsafe(
							"select id, runner_id, owner_person_id, created_at from grove_hosts order by id",
						),
					},
					{ concurrency: 1 },
				),
			);
		const beforePreflightInspection = await authorityState();
		const inspectedUnbound = await runtime.runPromise(
			browserAuth.inspectSession(new Headers({ cookie: sessionCookies })),
		);

		expect(inspectedUnbound).toMatchObject({
			user: { email: "operator@example.com", emailVerified: true },
			actor: null,
		});

		expect(await authorityState()).toEqual(beforePreflightInspection);

		const hydrated = await runtime.runPromise(
			browserAuth.hydrateSession(new Headers({ cookie: sessionCookies })),
		);

		expect(hydrated).toMatchObject({
			user: { email: "operator@example.com", emailVerified: true },
			actor: { kind: "person", name: "Grove Operator" },
		});

		expect(await runtime.runPromise(browserAuth.readiness)).toMatchObject({
			status: "ready",
			ownerPersonId: hydrated?.actor.actorId,
		});

		expect((await authorityState()).identities).toEqual([
			expect.objectContaining({
				issuer,
				subject: owner.subject,
				actor_id: hydrated?.actor.actorId,
			}),
		]);

		await runtime.runPromise(sql`update account set "providerId" = 'untrusted-provider'`);

		await expect(
			runtime.runPromise(browserAuth.hydrateSession(new Headers({ cookie: sessionCookies }))),
		).resolves.toBeNull();

		await runtime.runPromise(sql`update account set "providerId" = ${GROVE_OIDC_PROVIDER_ID}`);

		const accounts = await runtime.runPromise(
			sql.unsafe<{ accessToken: string | null; idToken: string | null }>(
				`select "accessToken", "idToken" from "account"`,
			),
		);

		expect(accounts[0]?.accessToken).toEqual(expect.any(String));
		expect(accounts[0]?.accessToken).not.toBe("provider-access-token");
		expect(accounts[0]?.idToken).toBeNull();
		const beforeBoundPreflightInspection = await authorityState();

		activeEvent = eventFor(
			new Request(`${origin}/settings`, { headers: { cookie: sessionCookies } }),
		);

		await runtime.runPromise(
			browserAuth.updateAccount(
				new Headers({ cookie: sessionCookies }),
				"Renamed Better Auth Operator",
			),
		);

		const inspectedBound = await runtime.runPromise(
			browserAuth.inspectSession(new Headers({ cookie: sessionCookies })),
		);

		expect(inspectedBound).toMatchObject({
			user: { name: "Renamed Better Auth Operator" },
			actor: { actorId: hydrated?.actor.actorId, name: "Grove Operator" },
		});

		expect(await authorityState()).toEqual(beforeBoundPreflightInspection);

		await expect(
			runtime.runPromise(browserAuth.hydrateSession(new Headers({ cookie: sessionCookies }))),
		).resolves.toMatchObject({
			actor: { actorId: hydrated?.actor.actorId, name: "Renamed Better Auth Operator" },
		});

		activeEvent = eventFor(
			new Request(`${origin}/__dev/log-me-out`, { headers: { cookie: sessionCookies } }),
		);

		const signedOut = await Effect.runPromise(
			browserAuth.endSession(new Headers({ cookie: sessionCookies }), "/signed-out"),
		);

		expect(signedOut.status).toBe(302);
		expect(signedOut.headers.get("location")).toBe("/signed-out");

		expect(signedOut.headers.getSetCookie().join("\n")).toMatch(
			/(?:__Secure-)?better-auth\.session_token=;.*Max-Age=0/i,
		);

		await expect(
			runtime.runPromise(browserAuth.hydrateSession(new Headers({ cookie: sessionCookies }))),
		).resolves.toBeNull();

		await expect(
			runtime.runPromise(
				browserAuth.updateAccount(new Headers({ cookie: sessionCookies }), "Unauthorized rename"),
			),
		).rejects.toThrow();

		// grove-smoke's session ends 10 minutes after it was minted, even though Better Auth's
		// refresh has moved its expiry out to 7 days.
		await runtime.runPromise(
			Effect.all(
				[
					sql`insert into "user" (id, name, email, "emailVerified")
						values ('grove-smoke', 'Grove smoke', 'grove-smoke@grove.invalid', true)`,
					sql`insert into account (id, "userId", "accountId", "providerId")
						values ('grove-smoke', 'grove-smoke', 'grove-smoke', ${GROVE_OIDC_PROVIDER_ID})`,
					sql`insert into grove_actors (id, kind, name)
						values ('person-grove-smoke', 'person', 'Grove smoke')`,
					sql`insert into grove_test_actors (actor_id) values ('person-grove-smoke')`,
					sql`insert into grove_persons (actor_id, better_auth_user_id)
						values ('person-grove-smoke', 'grove-smoke')`,
					sql`insert into grove_external_identities (actor_id, issuer, subject, use)
						values ('person-grove-smoke', ${issuer}, 'grove-smoke', 'browser')`,
					sql`insert into session (id, "userId", token, "expiresAt", "createdAt") values
						('smoke-fresh', 'grove-smoke', 'smoke-fresh', now() + interval '7 days', now() - interval '9 minutes'),
						('smoke-stale', 'grove-smoke', 'smoke-stale', now() + interval '7 days', now() - interval '11 minutes')`,
				],
				{ discard: true, concurrency: 1 },
			),
		);

		const cookieFor = async (token: string) =>
			new Headers({
				cookie: `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${await makeSignature(token, authConfig.secret)}`)}`,
			});

		activeEvent = eventFor(new Request(`${origin}/`));

		await expect(
			runtime.runPromise(browserAuth.hydrateSession(await cookieFor("smoke-fresh"))),
		).resolves.toMatchObject({ actor: { actorId: "person-grove-smoke" } });

		await expect(
			runtime.runPromise(browserAuth.hydrateSession(await cookieFor("smoke-stale"))),
		).resolves.toBeNull();

		// A real person's day-old session still works.
		await runtime.runPromise(sql`insert into session (id, "userId", token, "expiresAt", "createdAt")
			values ('person-old', ${hydrated?.user.id ?? ""}, 'person-old', now() + interval '6 days', now() - interval '1 day')`);

		await expect(
			runtime.runPromise(browserAuth.hydrateSession(await cookieFor("person-old"))),
		).resolves.toMatchObject({ actor: { actorId: hydrated?.actor.actorId } });

		includeIssuedAt = false;
		const missingIssuedAt = await beginAuthorization();
		const rejectedMissingIssuedAt = await completeAuthorization(
			missingIssuedAt.loginResponse,
			missingIssuedAt.url,
		);

		expect(rejectedMissingIssuedAt.headers.get("location")).toContain("unable_to_get_user_info");

		includeIssuedAt = true;
		audience = ["grove-browser", "another-client"];
		const missingAuthorizedParty = await beginAuthorization();
		const rejectedMissingAuthorizedParty = await completeAuthorization(
			missingAuthorizedParty.loginResponse,
			missingAuthorizedParty.url,
		);

		expect(rejectedMissingAuthorizedParty.headers.get("location")).toContain(
			"unable_to_get_user_info",
		);

		audience = "grove-browser";
		emailVerified = false;
		const unverifiedEmail = await beginAuthorization();
		const rejectedUnverifiedEmail = await completeAuthorization(
			unverifiedEmail.loginResponse,
			unverifiedEmail.url,
		);

		expect(rejectedUnverifiedEmail.headers.get("location")).toContain("unable_to_get_user_info");
	}, 60_000);

	it("fails construction when OIDC discovery does not match the pinned issuer", async () => {
		globalThis.fetch = (input) => {
			const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;

			if (url !== `${issuer}/.well-known/openid-configuration`) {
				throw new Error(`Unexpected OIDC request: ${url}`);
			}

			return Promise.resolve(
				Response.json({
					issuer: "https://unexpected-identity.example/realm/grove",
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					jwks_uri: `${issuer}/jwks`,
					id_token_signing_alg_values_supported: ["RS256"],
				}),
			);
		};

		const failure = await runtime.runPromise(
			Effect.flip(BetterAuth.pipe(Effect.provide(GroveBetterAuthLayer(authConfig)))),
		);

		expect(failure).toBeInstanceOf(BetterAuthInitializationError);
		expect(failure.cause).toBeInstanceOf(Error);

		if (!(failure.cause instanceof Error)) {
			throw new TypeError("Expected discovery failure to retain its cause");
		}

		expect(failure.cause.message).toContain("pinned issuer");
	});

	// Authentik's per-provider issuer ends in a slash, and its discovery repeats it exactly.
	it("accepts a provider whose issuer ends in a slash", async () => {
		globalThis.fetch = (input) => {
			const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;

			if (url !== `${issuer}/.well-known/openid-configuration`) {
				throw new Error(`Unexpected OIDC request: ${url}`);
			}

			return Promise.resolve(
				Response.json({
					issuer: `${issuer}/`,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					jwks_uri: `${issuer}/jwks`,
					id_token_signing_alg_values_supported: ["RS256"],
				}),
			);
		};

		const built = await runtime.runPromiseExit(
			BetterAuth.pipe(
				Effect.provide(GroveBetterAuthLayer({ ...authConfig, issuer: `${issuer}/` })),
			),
		);

		expect(built).toMatchObject({ _tag: "Success" });
	});
});
