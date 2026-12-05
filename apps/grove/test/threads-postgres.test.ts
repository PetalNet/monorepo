import "./api-env";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { expect, it } from "vitest";

import {
	ActorAuthority,
	ActorAuthorityLayer,
	CurrentPrincipal,
} from "../src/lib/server/actors/authority";
import { ThreadService, ThreadServiceLayer } from "../src/lib/server/threads/service";
import { startGrovePostgres, stopGrovePostgres } from "./postgres";

it("starts threads on a fixed account, idempotently, on behalf of the person behind an agent", async () => {
	const postgres = await startGrovePostgres();
	const database = PgClient.layer({ url: Redacted.make(postgres.databaseUrl) });
	const identity = { issuer: "https://owner.example", subject: "owner" };
	const actors = ActorAuthorityLayer({ homeOwner: identity }).pipe(Layer.provideMerge(database));
	const layer = (label: string) =>
		ThreadServiceLayer({
			accounts: [
				{ id: "max", label, engine: "claude", billing: "plan", configVolume: "grove-claude-max" },
			],
		}).pipe(Layer.provideMerge(actors));
	const runtime = ManagedRuntime.make(layer("Claude Max"));
	const as = <A, E>(
		principal: CurrentPrincipal["Service"],
		effect: Effect.Effect<A, E, ThreadService | CurrentPrincipal>,
	) => runtime.runPromiseExit(effect.pipe(Effect.provideService(CurrentPrincipal, principal)));

	try {
		const owner = await runtime.runPromise(
			Effect.flatMap(ActorAuthority, (authority) =>
				authority.bindBrowserIdentity({
					...identity,
					authUserId: "owner",
					name: "Owner",
					emailVerified: true,
				}),
			),
		);
		const agent = await runtime.runPromise(
			Effect.flatMap(ActorAuthority, (authority) =>
				authority.enrollSelf(
					{
						issuer: "https://machine.example",
						subject: "janet",
						scopes: new Set(["grove:mcp", "grove:agent:enroll"]),
					},
					{ name: "Janet" },
				),
			),
		);
		const input = {
			threadId: crypto.randomUUID(),
			title: "Fix the build",
			prompt: "Make CI green",
			accountId: "max",
		};

		const created = await as(
			owner,
			Effect.flatMap(ThreadService, (s) => s.create(input)),
		);

		expect(created).toMatchObject({
			_tag: "Success",
			value: { state: "queued", accountId: "max", onBehalfOf: owner.actorId, lastSeq: 2 },
		});

		// A retried start returns the same thread instead of starting a second one.
		const retried = await as(
			owner,
			Effect.flatMap(ThreadService, (s) => s.create(input)),
		);

		expect(retried).toEqual(created);

		const reused = await as(
			owner,
			Effect.flatMap(ThreadService, (s) => s.create({ ...input, title: "Something else" })),
		);

		expect(reused).toMatchObject({
			_tag: "Failure",
			cause: { reasons: [{ error: { _tag: "ThreadConflict" } }] },
		});

		const unknown = await as(
			owner,
			Effect.flatMap(ThreadService, (s) =>
				s.create({ ...input, threadId: crypto.randomUUID(), accountId: "ultra" }),
			),
		);

		expect(unknown).toMatchObject({
			_tag: "Failure",
			cause: { reasons: [{ error: { _tag: "ThreadNotFound" } }] },
		});

		// Work an agent starts is recorded as its owner's, so the origin rule can be enforced.
		const delegated = await as(
			agent,
			Effect.flatMap(ThreadService, (s) =>
				s.create({ ...input, threadId: crypto.randomUUID(), title: "Delegated" }),
			),
		);

		expect(delegated).toMatchObject({ _tag: "Success", value: { onBehalfOf: owner.actorId } });

		const listed = await as(
			owner,
			Effect.flatMap(ThreadService, (s) => s.list),
		);

		expect(listed).toMatchObject({
			_tag: "Success",
			value: { threads: [{ title: "Delegated" }, { title: "Fix the build" }] },
		});

		const log = await runtime.runPromise(
			Effect.flatMap(
				PgClient.PgClient,
				(sql) => sql`select seq::int, type, payload->>'text' as text from grove_thread_events
					where thread_id=${input.threadId} order by seq`,
			),
		);

		expect(log).toEqual([
			{ seq: 1, type: "thread_created", text: null },
			{ seq: 2, type: "user_message", text: "Make CI green" },
		]);

		// The configured label wins on restart; the account row is updated, not duplicated.
		await runtime.dispose();
		const restarted = ManagedRuntime.make(layer("Claude Max 5x"));
		const accounts = await restarted.runPromise(
			Effect.flatMap(ThreadService, (s) => s.accounts).pipe(
				Effect.provideService(CurrentPrincipal, owner),
			),
		);

		expect(accounts.accounts).toEqual([
			{
				accountId: "max",
				label: "Claude Max 5x",
				engine: "claude",
				billing: "plan",
				maxRunning: 2,
				heldUntil: null,
			},
		]);

		await restarted.dispose();
	} finally {
		await runtime.dispose();
		await stopGrovePostgres();
	}
}, 120_000);
