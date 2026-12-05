import "./api-env";
import { execFileSync } from "node:child_process";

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
import { renderEvent } from "../src/lib/threads/render";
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
		accounts: ["fake", "fake-shared", "fake-billing", "fake-limited"].map((id) => ({
			id,
			label: id,
			engine: "fake" as const,
			billing: "plan" as const,
			configVolume: "unused",
		})),
	});
	const runner = ThreadRunnerLayer({ tickMillis: 200 }).pipe(
		Layer.provide(
			SandboxLayer({
				docker: process.env.GROVE_SANDBOX_DOCKER ?? "docker",
				sandboxImage: "unused",
				fakeImage: "node:24-alpine",
				egressAllow: [],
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
	// An idle thread waits on its person; the list shows what it did last.
	expect(first.thread.attention).toBe("needs_you");
	expect(first.thread.statusLine).toBe("Turn done: Hello.");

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
	expect(log.thread.attention).toBe("error");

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
	expect(onHold.thread.attention).toBe("held");

	const accounts = await as(Effect.flatMap(ThreadService, (s) => s.accounts));

	expect(accounts.accounts.find((a) => a.accountId === "fake")?.heldUntil).not.toBeNull();

	// Usage reports the newest reading of each limit, so the rejection replaces the earlier warning.
	const usage = await as(Effect.flatMap(ThreadService, (s) => s.usage));
	const fake = usage.accounts.find((a) => a.accountId === "fake");

	expect(fake?.heldUntil).not.toBeNull();

	expect(fake?.limits).toEqual([
		expect.objectContaining({ type: "five_hour", status: "rejected", utilization: null }),
	]);

	expect(fake?.limits[0]?.resetsAt).toBe(
		onHold.thread.heldUntil && new Date(onHold.thread.heldUntil).toISOString(),
	);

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

	// The hold stops the engine at the rejected frame, so whether its trailing result (which marks
	// the prompt taken in) is read first is a race: resume then sends "continue", or the prompt again.
	const resume = resumed.events.findLast((event) => event.type === "user_message");

	const nudge = resume?.payload as { text?: unknown; onBehalfOf?: unknown } | undefined;

	expect(nudge?.onBehalfOf).toBe(owner.actorId);
	expect(["continue", "Read the repo"]).toContain(nudge?.text);

	expect(
		resumed.events
			.filter((event) => event.type === "engine_started")
			.map((event) => (event.payload as { resume: boolean }).resume),
	).toEqual([false, true]);

	expect(JSON.stringify(resumed.events)).toContain("Continuing after the reset");
	expect((await waitFor(waiting, ["idle", "failed"])).thread.state).toBe("idle");

	expect(
		(await as(Effect.flatMap(ThreadService, (s) => s.accounts))).accounts.find(
			(a) => a.accountId === "fake",
		)?.heldUntil,
	).toBeNull();
}, 180_000);

const start = async (accountId: string, model: string, prompt = "Go") => {
	const threadId = crypto.randomUUID();

	await as(
		Effect.flatMap(ThreadService, (s) =>
			s.create({ threadId, title: model, prompt, accountId, model }),
		),
	);

	return threadId;
};

it("shows a sub-agent's work nested under the Task call that started it", async () => {
	const threadId = await start("fake", "sub-agent");
	const log = await waitFor(threadId, ["idle", "failed"]);

	expect(log.thread.state).toBe("idle");

	const lines = log.events.flatMap((event) => renderEvent(event.type, event.payload));

	// Only the sub-agent's own frames nest; the Task call and its final result are the main agent's.
	expect(lines.filter((line) => line.subAgent).map((line) => line.text)).toEqual([
		"Listing the top level.",
		'Bash {"command":"ls"}',
		"→ README.md\npackage.json",
	]);

	expect(lines.find((line) => line.text.startsWith("Task "))?.subAgent).toBeUndefined();
	expect(log.thread.statusLine).toBe("Turn done: Surveyed.");
}, 120_000);

const messageIds = (log: ThreadEvents) =>
	log.events
		.filter((event) => event.type === "user_message")
		.map((event) => (event.payload as { messageId: string }).messageId);

it("holds a sibling cut off mid-turn and resends its prompt at the reset, without a duplicate", async () => {
	const sibling = await start("fake-shared", "slow", "Long job");

	await waitFor(sibling, ["running"]);

	const limited = await start("fake-shared", "rate-limit");
	const onHold = await waitFor(sibling, ["held_quota", "idle", "failed"]);

	expect(onHold.thread.state).toBe("held_quota");

	expect((await waitFor(limited, ["held_quota", "idle", "failed"])).thread.state).toBe(
		"held_quota",
	);

	const resumed = await waitFor(sibling, ["idle", "failed"]);

	expect(resumed.thread.state).toBe("idle");
	// One hold each, and the cut-off prompt went again instead of a "continue" on top of it.
	expect(resumed.events.filter((event) => event.type === "quota_hold")).toHaveLength(1);
	expect(messageIds(resumed)).toHaveLength(1);
	expect(JSON.stringify(resumed.events)).toContain("Picked up where I left off.");
	expect((await waitFor(limited, ["idle", "failed"])).thread.state).toBe("idle");
}, 180_000);

it("stops every thread on the account at paid overage and refuses new work on it", async () => {
	const sibling = await start("fake-billing", "slow");

	await waitFor(sibling, ["running"]);

	const paid = await start("fake-billing", "overage");

	expect((await waitFor(paid, ["stopped_billing", "idle", "failed"])).thread.state).toBe(
		"stopped_billing",
	);

	const stopped = await waitFor(sibling, ["stopped_billing", "idle", "failed"]);

	expect(stopped.thread.state).toBe("stopped_billing");

	expect(stopped.events.findLast((event) => event.type === "engine_stopped")?.payload).toEqual({
		reason: "The account moved onto overage usage",
	});

	const refused = await runtime.runPromiseExit(
		Effect.flatMap(ThreadService, (s) =>
			s.create({
				threadId: crypto.randomUUID(),
				title: "After",
				prompt: "Hi",
				accountId: "fake-billing",
				model: "echo",
			}),
		).pipe(Effect.provideService(CurrentPrincipal, owner)),
	);

	const refusedMessage = await runtime.runPromiseExit(
		Effect.flatMap(ThreadService, (s) => s.message({ threadId: paid, text: "keep going" })).pipe(
			Effect.provideService(CurrentPrincipal, owner),
		),
	);

	for (const exit of [refused, refusedMessage]) {
		expect(exit).toMatchObject({
			_tag: "Failure",
			cause: { reasons: [{ error: { _tag: "ThreadConflict" } }] },
		});
	}
}, 180_000);

it("fails a thread held five times in a row", async () => {
	const threadId = await start("fake-limited", "always-limited");
	const log = await waitFor(threadId, ["failed", "idle"], Date.now() + 150_000);

	expect(log.thread.state).toBe("failed");
	expect(log.events.filter((event) => event.type === "quota_hold")).toHaveLength(5);

	expect(
		log.events.at(-1)?.type === "engine_stopped" || log.events.at(-1)?.type === "engine_exited",
	).toBe(true);
}, 180_000);

it("starts fresh after a launch that never reported a session", async () => {
	const threadId = await start("fake", "crash");

	expect((await waitFor(threadId, ["failed", "idle"])).thread.state).toBe("failed");

	await as(Effect.flatMap(ThreadService, (s) => s.message({ threadId, text: "Try again" })));
	await sleep(300);

	const log = await waitFor(threadId, ["failed", "idle"]);

	expect(
		log.events
			.filter((event) => event.type === "engine_started")
			.map((event) => (event.payload as { resume: boolean }).resume),
	).toEqual([false, false]);
}, 180_000);

it("counts a turn that echoes no message IDs as taking in what was delivered", async () => {
	const threadId = await start("fake", "no-echo");
	const log = await waitFor(threadId, ["idle", "failed"]);

	expect(log.thread.state).toBe("idle");

	expect(log.events.find((event) => event.type === "turn_end")?.payload).toEqual({
		ok: true,
		consumed: messageIds(log),
	});
}, 180_000);

it("removes a stopped thread's container and workspace volume", async () => {
	const threadId = await start("fake", "slow");

	await waitFor(threadId, ["running"]);
	await as(Effect.flatMap(ThreadService, (s) => s.stop({ threadId })));

	const removed = async (deadline: number): Promise<ThreadEvents> => {
		const log = await waitFor(threadId, ["stopped"]);

		if (log.events.some((event) => event.type === "workspace_removed")) {
			return log;
		}

		if (Date.now() > deadline) {
			throw new Error(JSON.stringify(log.events.map((e) => e.type)));
		}

		await sleep(250);

		return removed(deadline);
	};

	const log = await removed(Date.now() + 60_000);

	const docker = process.env.GROVE_SANDBOX_DOCKER ?? "docker";
	const volumes = execFileSync(docker, ["volume", "ls", "-q"], { encoding: "utf8" });
	const containers = execFileSync(docker, ["ps", "-a", "--format", "{{.Names}}"], {
		encoding: "utf8",
	});

	expect(volumes).not.toContain(`grove-ws-${threadId}`);
	expect(containers).not.toContain(`grove-thread-${threadId}`);
	expect(log.thread.state).toBe("stopped");
}, 180_000);
