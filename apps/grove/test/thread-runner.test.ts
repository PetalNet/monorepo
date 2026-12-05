import "./api-env";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
	ActorAuthority,
	ActorAuthorityLayer,
	CurrentPrincipal,
	type PersonPrincipal,
} from "../src/lib/server/actors/authority";
import { ThreadRunnerLayer } from "../src/lib/server/threads/runner";
import { SandboxLayer } from "../src/lib/server/threads/sandbox";
import { ThreadService, ThreadServiceLayer } from "../src/lib/server/threads/service";
import type { ThreadEvents } from "../src/lib/threads/schema";
import { startGrovePostgres, stopGrovePostgres } from "./postgres";

// The engine runs in a sibling container on the test's Docker host, as it does in production.
const identity = { issuer: "https://owner.example", subject: "owner" };
let runtime: ManagedRuntime.ManagedRuntime<
	ThreadService | ActorAuthority | PgClient.PgClient,
	unknown
>;
let owner: PersonPrincipal;

beforeAll(async () => {
	const postgres = await startGrovePostgres();
	const database = PgClient.layer({ url: Redacted.make(postgres.databaseUrl) });
	const actors = ActorAuthorityLayer({ homeOwner: identity }).pipe(Layer.provideMerge(database));
	const threads = ThreadServiceLayer({
		accounts: [
			{ id: "fake", label: "Fake", engine: "fake", billing: "plan", configVolume: "unused" },
		],
	});
	const runner = ThreadRunnerLayer({ tickMillis: 200 }).pipe(
		Layer.provide(
			SandboxLayer({
				docker: process.env.GROVE_SANDBOX_DOCKER ?? "docker",
				sandboxImage: "unused",
				fakeImage: "node:24-alpine",
				fakeResetInSeconds: 4,
			}),
		),
		Layer.provide(NodeServices.layer),
	);

	runtime = ManagedRuntime.make(Layer.mergeAll(threads, runner).pipe(Layer.provideMerge(actors)));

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

const as = <A, E>(effect: Effect.Effect<A, E, ThreadService | CurrentPrincipal>) =>
	runtime.runPromise(effect.pipe(Effect.provideService(CurrentPrincipal, owner)));

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

const waitFor = async (
	threadId: string,
	states: readonly string[],
	deadline = Date.now() + 90_000,
): Promise<ThreadEvents> => {
	const log = await as(Effect.flatMap(ThreadService, (s) => s.events({ threadId })));

	if (states.includes(log.thread.state)) {
		return log;
	}

	if (Date.now() > deadline) {
		throw new Error(
			`Thread stayed ${log.thread.state}: ${JSON.stringify(log.events.map((e) => e.type))}`,
		);
	}

	await sleep(250);

	return waitFor(threadId, states, deadline);
};

it("runs the fake engine in a container, logs its frames, and resumes on a follow-up message", async () => {
	const threadId = crypto.randomUUID();

	await as(
		Effect.flatMap(ThreadService, (s) =>
			s.create({ threadId, title: "Echo", prompt: "Say hello", accountId: "fake", model: "echo" }),
		),
	);

	const first = await waitFor(threadId, ["idle", "failed"]);

	expect(first.thread.state).toBe("idle");

	const prompt = first.events.find((event) => event.type === "user_message");
	const types = first.events.map((event) => event.type);

	expect(types.slice(0, 3)).toEqual(["thread_created", "user_message", "engine_started"]);

	expect(
		first.events
			.filter((event) => event.type === "engine")
			.map((event) => (event.payload as { type: string }).type),
	).toEqual(["system", "assistant", "result"]);

	// The engine echoed the prompt's ID, so it counts as taken in and is never sent again.
	expect(first.events.find((event) => event.type === "turn_end")?.payload).toEqual({
		ok: true,
		consumed: [(prompt?.payload as { messageId: string } | undefined)?.messageId],
	});

	// Sequence numbers are dense and server-assigned.
	expect(first.events.map((event) => event.seq)).toEqual(first.events.map((_, index) => index + 1));

	await as(Effect.flatMap(ThreadService, (s) => s.message({ threadId, text: "Once more" })));

	const second = await waitFor(threadId, ["idle", "failed"]);
	const restarts = second.events.filter((event) => event.type === "engine_started");

	expect(second.thread.state).toBe("idle");

	expect(restarts.map((event) => (event.payload as { resume: boolean }).resume)).toEqual([
		false,
		true,
	]);

	expect(
		second.events.some(
			(event) => event.type === "engine" && JSON.stringify(event.payload).includes("Resumed."),
		),
	).toBe(true);
}, 180_000);

it("fails closed when a plan thread's engine authenticates with an API key", async () => {
	const threadId = crypto.randomUUID();

	await as(
		Effect.flatMap(ThreadService, (s) =>
			s.create({ threadId, title: "Key", prompt: "Hi", accountId: "fake", model: "api-key" }),
		),
	);

	const log = await waitFor(threadId, ["failed", "idle"]);

	expect(log.thread.state).toBe("failed");

	expect(log.events.find((event) => event.type === "engine_stopped")?.payload).toEqual({
		reason: "Plan thread authenticated with ANTHROPIC_API_KEY, not the plan login",
	});
}, 180_000);

it("holds the whole account at a rejected limit and resumes every thread at the reset", async () => {
	const held = crypto.randomUUID();

	await as(
		Effect.flatMap(ThreadService, (s) =>
			s.create({
				threadId: held,
				title: "Limit",
				prompt: "Read the repo",
				accountId: "fake",
				model: "rate-limit",
			}),
		),
	);

	const onHold = await waitFor(held, ["held_quota", "idle", "failed"]);

	expect(onHold.thread.state).toBe("held_quota");
	expect(onHold.thread.heldUntil).not.toBeNull();

	const accounts = await as(Effect.flatMap(ThreadService, (s) => s.accounts));

	expect(accounts.accounts[0]?.heldUntil).not.toBeNull();

	// A thread started on a held account waits for the reset; it is never moved elsewhere.
	const waiting = crypto.randomUUID();

	await as(
		Effect.flatMap(ThreadService, (s) =>
			s.create({
				threadId: waiting,
				title: "Waits",
				prompt: "Hi",
				accountId: "fake",
				model: "echo",
			}),
		),
	);

	await sleep(500);

	const queued = await as(Effect.flatMap(ThreadService, (s) => s.events({ threadId: waiting })));

	expect(queued.thread.state).toBe("queued");

	const resumed = await waitFor(held, ["idle", "failed"]);

	expect(resumed.thread.state).toBe("idle");
	expect(resumed.thread.heldUntil).toBeNull();

	const types = resumed.events.map((event) => event.type);

	expect(types).toContain("quota_hold");

	const resume = resumed.events.findLast((event) => event.type === "user_message");

	expect(resume?.payload).toMatchObject({ text: "continue", onBehalfOf: owner.actorId });

	expect(
		resumed.events
			.filter((event) => event.type === "engine_started")
			.map((event) => (event.payload as { resume: boolean }).resume),
	).toEqual([false, true]);

	expect(JSON.stringify(resumed.events)).toContain("Continuing after the reset");
	expect((await waitFor(waiting, ["idle", "failed"])).thread.state).toBe("idle");

	expect(
		(await as(Effect.flatMap(ThreadService, (s) => s.accounts))).accounts[0]?.heldUntil,
	).toBeNull();
}, 180_000);

it("stops for good when the account moves onto paid overage", async () => {
	const threadId = crypto.randomUUID();

	await as(
		Effect.flatMap(ThreadService, (s) =>
			s.create({ threadId, title: "Overage", prompt: "Go", accountId: "fake", model: "overage" }),
		),
	);

	const log = await waitFor(threadId, ["stopped_billing", "idle", "failed"]);

	expect(log.thread.state).toBe("stopped_billing");

	expect(log.events.find((event) => event.type === "engine_stopped")?.payload).toEqual({
		reason: "The account moved onto overage usage",
	});

	const refused = await runtime.runPromiseExit(
		Effect.flatMap(ThreadService, (s) => s.message({ threadId, text: "keep going" })).pipe(
			Effect.provideService(CurrentPrincipal, owner),
		),
	);

	expect(refused).toMatchObject({
		_tag: "Failure",
		cause: { reasons: [{ error: { _tag: "ThreadConflict" } }] },
	});
}, 180_000);
