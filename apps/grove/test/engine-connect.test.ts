import "./api-env";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
	ActorAuthority,
	ActorAuthorityLayer,
	CurrentPrincipal,
	type AgentPrincipal,
	type PersonPrincipal,
} from "../src/lib/server/actors/authority";
import { EngineConnect, EngineConnectLayer } from "../src/lib/server/threads/connect";
import { Sandbox, SandboxError } from "../src/lib/server/threads/sandbox";
import { startGrovePostgres, stopGrovePostgres } from "./postgres";

/**
 * Stands in for `grove-connect` (`claude setup-token`) in the sandbox image: it prints the sign-in
 * URL, refuses a code without a `#` the way claude 2.1.337 does, and exits after storing a token
 * for a full code.
 */
const loggedIn = new Set<string>();
const loginArgs: { configVolume: string }[] = [];

const FakeSandbox = Layer.succeed(Sandbox, {
	start: () => Effect.die("unused"),
	reap: () => Effect.void,
	discard: () => Effect.succeed(true),
	login: (account, callbacks) =>
		Effect.gen(function* () {
			loginArgs.push(account);
			yield* callbacks.onLine("Opening browser to sign in…");
			yield* callbacks.onLine("If the browser didn't open, visit:");
			yield* callbacks.onLine("https://claude.ai/oauth/authorize?code=true&state=fake");

			return {
				container: "fake-login",
				send: (line: string) =>
					line.includes("#")
						? Effect.sync(() => loggedIn.add(account.configVolume)).pipe(
								Effect.andThen(callbacks.onExit(0)),
							)
						: callbacks.onLine(
								"Paste code here if prompted > That doesn't look like the full code. Copy all of it, including the # in the middle.",
							),
				close: Effect.void,
				stop: Effect.void,
			};
		}),
	authStatus: (configVolume) =>
		configVolume === "broken"
			? Effect.fail(new SandboxError({ message: "docker failed" }))
			: Effect.succeed(
					JSON.stringify({
						loggedIn: loggedIn.has(configVolume),
						authMethod: loggedIn.has(configVolume) ? "oauth_token" : "none",
						loginExpiresAt: null,
					}),
				),
	logout: (configVolume) => Effect.sync(() => loggedIn.delete(configVolume)),
});

const identity = { issuer: "https://owner.example", subject: "owner" };
let runtime: ManagedRuntime.ManagedRuntime<EngineConnect | ActorAuthority, unknown>;
let owner: PersonPrincipal;

beforeAll(async () => {
	const postgres = await startGrovePostgres();
	const database = PgClient.layer({ url: Redacted.make(postgres.databaseUrl) });
	const actors = ActorAuthorityLayer({ homeOwner: identity }).pipe(Layer.provideMerge(database));
	const connect = EngineConnectLayer({
		accounts: [
			{
				id: "max",
				label: "Max",
				engine: "claude",
				billing: "plan",
				configVolume: "vol-max",
				email: "owner@example.com",
			},
			{ id: "fake", label: "Fake", engine: "fake", billing: "plan", configVolume: "unused" },
		],
	}).pipe(Layer.provide(FakeSandbox));

	runtime = ManagedRuntime.make(connect.pipe(Layer.provideMerge(actors)));

	owner = await runtime.runPromise(
		Effect.flatMap(ActorAuthority, (authority) =>
			authority.bindBrowserIdentity({
				...identity,
				authUserId: "owner",
				name: "Owner",
				emailVerified: true,
			}),
		),
	);
}, 120_000);

afterAll(async () => {
	await runtime.dispose();
	await stopGrovePostgres();
}, 60_000);

const as = <A, E>(
	principal: PersonPrincipal | AgentPrincipal,
	effect: Effect.Effect<A, E, EngineConnect | CurrentPrincipal>,
) => runtime.runPromiseExit(effect.pipe(Effect.provideService(CurrentPrincipal, principal)));

const ok = <A, E>(effect: Effect.Effect<A, E, EngineConnect | CurrentPrincipal>) =>
	runtime.runPromise(effect.pipe(Effect.provideService(CurrentPrincipal, owner)));

it("connects a claude account through claude's own sign-in, then disconnects it", async () => {
	const before = await ok(Effect.flatMap(EngineConnect, (s) => s.connections));

	// Only claude accounts can be connected; the fake engine needs no login.
	expect(before.accounts.map((a) => [a.accountId, a.connected, a.loginUrl])).toEqual([
		["max", false, null],
	]);

	const started = await ok(Effect.flatMap(EngineConnect, (s) => s.begin({ accountId: "max" })));

	expect(started.loginUrl).toBe("https://claude.ai/oauth/authorize?code=true&state=fake");
	expect(loginArgs.at(-1)).toEqual({ configVolume: "vol-max" });

	// A code claude refuses ends the sign-in, with claude's own reason; the person starts again.
	const refused = await as(
		owner,
		Effect.flatMap(EngineConnect, (s) => s.complete({ accountId: "max", code: "half" })),
	);

	expect(refused).toMatchObject({
		_tag: "Failure",
		cause: {
			reasons: [{ error: { _tag: "ThreadConflict" } }],
		},
	});

	expect(
		(await ok(Effect.flatMap(EngineConnect, (s) => s.connections))).accounts[0]?.loginUrl,
	).toBeNull();

	await ok(Effect.flatMap(EngineConnect, (s) => s.begin({ accountId: "max" })));

	const connected = await ok(
		Effect.flatMap(EngineConnect, (s) => s.complete({ accountId: "max", code: "abc#def" })),
	);

	expect(connected).toMatchObject({
		connected: true,
		method: "oauth_token",
		expiresAt: null,
		loginUrl: null,
	});

	expect(JSON.stringify(refused)).toContain("including the # in the middle");

	// The sign-in is over: another code has nothing to go to.
	const late = await as(
		owner,
		Effect.flatMap(EngineConnect, (s) => s.complete({ accountId: "max", code: "x#y" })),
	);

	expect(late).toMatchObject({ _tag: "Failure" });

	const disconnected = await ok(
		Effect.flatMap(EngineConnect, (s) => s.disconnect({ accountId: "max" })),
	);

	expect(disconnected.connected).toBe(false);
}, 60_000);

it("refuses agents and unknown accounts", async () => {
	const agent: AgentPrincipal = {
		kind: "agent",
		actorId: "agent-x",
		name: "Agent",
		homeHostId: "home",
		ownerPersonId: owner.actorId,
		issuer: "https://machine.example",
		subject: "agent-x",
		scopes: new Set(["grove:mcp"]),
	};
	const denied = await as(
		agent,
		Effect.flatMap(EngineConnect, (s) => s.begin({ accountId: "max" })),
	);

	expect(denied).toMatchObject({
		_tag: "Failure",
		cause: { reasons: [{ error: { _tag: "ActorDenied" } }] },
	});

	const unknown = await as(
		owner,
		Effect.flatMap(EngineConnect, (s) => s.begin({ accountId: "fake" })),
	);

	expect(unknown).toMatchObject({
		_tag: "Failure",
		cause: { reasons: [{ error: { _tag: "ThreadNotFound" } }] },
	});
}, 60_000);
