import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, Schedule, Schema } from "effect";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { ThreadState } from "../../threads/schema";
import { decide, parseFrame, userMessageLine, type Billing } from "./engine";
import { makeThreadLog } from "./log";
import { Sandbox, containerName, type RunningEngine } from "./sandbox";

/** After this many holds without a successful turn, the thread fails rather than retrying. */
const MAX_CONSECUTIVE_HOLDS = 5;

interface Running {
	/** Set once the container has started; output only follows the first message sent to it. */
	engine: RunningEngine | undefined;
	readonly accountId: string;
	readonly billing: Billing;
	readonly sessionId: string;
	/** Message IDs written to the engine's stdin. */
	readonly delivered: Set<string>;
	/** Set once Grove ended the engine on purpose, so its exit is not a failure. */
	closing: boolean;
	sawFrame: boolean;
}

const QueuedRow = Schema.Struct({
	id: Schema.String,
	account_id: Schema.String,
	session_id: Schema.String,
	model: Schema.NullOr(Schema.String),
	repository: Schema.NullOr(Schema.String),
	engine: Schema.Literals(["claude", "fake"]),
	billing: Schema.Literals(["plan", "api_key"]),
	config_volume: Schema.String,
	max_running: Schema.Finite,
	account_held: Schema.Boolean,
	resume: Schema.Boolean,
});

type QueuedRow = typeof QueuedRow.Type;

/**
 * Runs queued threads, one engine container each, on this Grove's Docker host. One supervisor per
 * Grove process: engines die with it, and a restart marks their turns as aborted.
 */
export const ThreadRunnerLayer = (config: { readonly tickMillis: number }) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const sql = yield* PgClient.PgClient;
			const log = yield* makeThreadLog;
			const sandbox = yield* Sandbox;
			const engines = new Map<string, Running>();
			const threadState = SqlSchema.findAll({
				Request: Schema.String,
				Result: Schema.Struct({ state: Schema.String }),
				execute: (threadId) => sql`select state from grove_threads where id = ${threadId}`,
			});
			const queuedThreads = SqlSchema.findAll({
				Request: Schema.Void,
				Result: QueuedRow,
				execute: () => sql`
					select t.id::text, t.account_id, t.session_id::text, t.model, t.repository,
						a.engine, a.billing, a.config_volume, a.max_running,
						coalesce(a.held_until > now(), false) as account_held,
						exists(select 1 from grove_thread_events e
							where e.thread_id = t.id and e.type = 'engine_started') as resume
					from grove_threads t join grove_engine_accounts a on a.id = t.account_id
					where t.state = 'queued' order by t.created_at`,
			});
			const consecutiveHolds = SqlSchema.findAll({
				Request: Schema.String,
				Result: Schema.Struct({ count: Schema.Finite }),
				execute: (threadId) => sql`
					select count(*)::int as count from grove_thread_events
					where thread_id = ${threadId} and type = 'quota_hold' and seq > coalesce((
						select max(seq) from grove_thread_events
						where thread_id = ${threadId} and type = 'turn_end' and (payload->>'ok')::boolean), 0)`,
			});
			const dueHeld = SqlSchema.findAll({
				Request: Schema.Void,
				Result: Schema.Struct({ id: Schema.String, on_behalf_of: Schema.String }),
				execute: () => sql`
					select t.id::text, t.on_behalf_of_actor_id as on_behalf_of
					from grove_threads t join grove_engine_accounts a on a.id = t.account_id
					where t.state = 'held_quota' and t.held_until <= now()
						and (a.held_until is null or a.held_until <= now())`,
			});
			const inFlight = SqlSchema.findAll({
				Request: Schema.Void,
				Result: Schema.Struct({ id: Schema.String }),
				execute: () =>
					sql`select id::text from grove_threads where state in ('starting', 'running')`,
			});

			const finish = (threadId: string, running: Running, state: ThreadState, reason: string) =>
				Effect.gen(function* () {
					running.closing = true;

					yield* log.append(threadId, [{ type: "engine_stopped", payload: { reason } }], {
						state,
						containerId: null,
					});

					yield* running.engine?.stop ?? Effect.void;
				});

			/**
			 * The quota brake: a limit holds the whole account, so every thread on it waits for the
			 * reset; none moves to another account. A thread held too often in a row fails instead.
			 */
			const hold = (threadId: string, running: Running, until: number, reason: string) =>
				Effect.gen(function* () {
					const heldUntil = new Date(until).toISOString();

					yield* sql`
						update grove_engine_accounts
						set held_until = greatest(coalesce(held_until, ${heldUntil}::timestamptz), ${heldUntil}::timestamptz)
						where id = ${running.accountId}`;

					const others = [...engines].filter(
						([id, other]) =>
							id !== threadId && other.accountId === running.accountId && !other.closing,
					);

					for (const [id, other] of [[threadId, running] as const, ...others]) {
						other.closing = true;

						const holds = yield* consecutiveHolds(id);

						yield* (holds[0]?.count ?? 0) >= MAX_CONSECUTIVE_HOLDS
							? log.append(
									id,
									[
										{
											type: "engine_stopped",
											payload: {
												reason: `Held ${String(MAX_CONSECUTIVE_HOLDS)} times in a row: ${reason}`,
											},
										},
									],
									{ state: "failed", heldUntil: null, containerId: null },
								)
							: log.append(
									id,
									[
										{
											type: "quota_hold",
											payload: { until: heldUntil, reason, account: running.accountId },
										},
									],
									{ state: "held_quota", heldUntil, containerId: null },
								);

						yield* other.engine?.stop ?? Effect.void;
					}
				});

			/** At the reset, each held thread continues with a message recorded as its owner's. */
			const resumeHeld = Effect.gen(function* () {
				yield* sql`update grove_engine_accounts set held_until = null where held_until <= now()`;

				const due = yield* dueHeld(undefined);

				yield* Effect.forEach(
					due,
					(row) =>
						log.append(
							row.id,
							[
								{
									type: "user_message",
									payload: {
										messageId: crypto.randomUUID(),
										text: "continue",
										from: "grove",
										onBehalfOf: row.on_behalf_of,
										reason: "Quota reset",
									},
								},
							],
							{ state: "queued", heldUntil: null },
						),
					{ discard: true, concurrency: 1 },
				);
			});

			const deliver = (threadId: string, running: Running) =>
				Effect.gen(function* () {
					// An engine being stopped must not take in a message its successor needs.
					if (running.closing) {
						return;
					}

					const pending = yield* log.unconsumed(threadId);

					for (const message of pending) {
						if (!running.delivered.has(message.messageId)) {
							running.delivered.add(message.messageId);

							yield* (running.engine?.send ?? (() => Effect.void))(
								userMessageLine({ ...message, sessionId: running.sessionId }),
							);
						}
					}
				});

			const onLine = (threadId: string, running: Running) => (line: string) =>
				Effect.gen(function* () {
					const frame = parseFrame(line);

					if (!frame) {
						return;
					}

					const first = !running.sawFrame;

					running.sawFrame = true;

					yield* log.append(
						threadId,
						[{ type: "engine", payload: frame }],
						first ? { state: "running" } : {},
					);

					const decision = decide(frame, running.billing, Date.now());

					if (running.closing && decision.action !== "turn_end") {
						return;
					}

					switch (decision.action) {
						case "none": {
							return;
						}
						case "turn_end": {
							yield* log.append(threadId, [
								{
									type: "turn_end",
									payload: { ok: decision.ok, consumed: decision.consumed },
								},
							]);

							// The engine is already being stopped (held, failed or stopped): record
							// what it took in, so nothing is sent twice, and change nothing else.
							if (running.closing) {
								return;
							}

							const pending = yield* log.unconsumed(threadId);

							// A message delivered but not yet taken in starts the engine's next turn.
							if (pending.some((message) => running.delivered.has(message.messageId))) {
								return;
							}

							running.closing = true;
							yield* log.append(threadId, [], { state: "idle" });
							yield* running.engine?.close ?? Effect.void;

							return;
						}
						case "fail": {
							yield* finish(threadId, running, "failed", decision.reason);

							return;
						}
						case "hold": {
							yield* hold(threadId, running, decision.until, decision.reason);

							return;
						}
						// Paid usage is a hard stop that needs the account owner, never a hold.
						case "stop_billing": {
							yield* finish(threadId, running, "stopped_billing", decision.reason);
						}
					}
				}).pipe(Effect.catchCause((cause) => Effect.logError("Grove engine frame", cause)));

			const onExit = (threadId: string, running: Running) => (code: number | null) =>
				Effect.gen(function* () {
					engines.delete(threadId);

					yield* running.closing
						? log.append(threadId, [{ type: "engine_exited", payload: { code } }], {
								containerId: null,
							})
						: log.append(threadId, [{ type: "engine_exited", payload: { code } }], {
								state: "failed",
								containerId: null,
							});
				}).pipe(Effect.catchCause((cause) => Effect.logError("Grove engine exit", cause)));

			const start = (row: QueuedRow) =>
				Effect.gen(function* () {
					const running: Running = {
						engine: undefined,
						accountId: row.account_id,
						billing: row.billing,
						sessionId: row.session_id,
						delivered: new Set(),
						closing: false,
						sawFrame: false,
					};

					yield* log.append(
						row.id,
						[
							{
								type: "engine_started",
								payload: { container: containerName(row.id), resume: row.resume },
							},
						],
						{ state: "starting", containerId: containerName(row.id) },
					);

					const engine = yield* sandbox
						.start(
							{
								threadId: row.id,
								sessionId: row.session_id,
								resume: row.resume,
								engine: row.engine,
								configVolume: row.config_volume,
								model: row.model,
								repository: row.repository,
							},
							{ onLine: onLine(row.id, running), onExit: onExit(row.id, running) },
						)
						.pipe(
							Effect.catchTag("SandboxError", (error) =>
								log
									.append(row.id, [{ type: "engine_failed", payload: { reason: error.message } }], {
										state: "failed",
										containerId: null,
									})
									.pipe(Effect.as(undefined)),
							),
						);

					if (!engine) {
						return;
					}

					running.engine = engine;
					engines.set(row.id, running);
					yield* deliver(row.id, running);
				});

			const tick = Effect.gen(function* () {
				yield* resumeHeld;

				// Stop engines whose thread was stopped; deliver messages sent mid-turn.
				for (const [threadId, running] of engines) {
					const rows = yield* threadState(threadId);

					yield* rows[0]?.state === "stopped"
						? finish(threadId, running, "stopped", "Stopped by request")
						: deliver(threadId, running);
				}

				const queued = yield* queuedThreads(undefined);

				for (const row of queued) {
					const active = [...engines.values()].filter(
						(running) => running.accountId === row.account_id,
					).length;

					if (!row.account_held && active < row.max_running && !engines.has(row.id)) {
						yield* start(row);
					}
				}
			});

			// Engines die with Grove: a turn in flight at a restart has an unknown outcome.
			const interrupted = yield* inFlight(undefined);

			yield* Effect.forEach(
				interrupted,
				(row) =>
					log.append(
						row.id,
						[{ type: "turn_aborted", payload: { reason: "Grove restarted; outcome unknown" } }],
						{ state: "idle", containerId: null },
					),
				{ discard: true, concurrency: 1 },
			);

			yield* sandbox.reap(new Set());

			yield* Effect.addFinalizer(() =>
				Effect.forEach([...engines.values()], (running) => running.engine?.stop ?? Effect.void, {
					discard: true,
					concurrency: "unbounded",
				}),
			);

			yield* tick.pipe(
				Effect.catchCause((cause) => Effect.logError("Grove runner tick failed", cause)),
				Effect.repeat(Schedule.spaced(config.tickMillis)),
				Effect.forkScoped,
			);
		}),
	);
