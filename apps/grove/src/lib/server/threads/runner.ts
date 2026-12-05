import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, Schedule, Schema } from "effect";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { ThreadState } from "../../threads/schema";
import { decide, parseFrame, userMessageLine, type Billing } from "./engine";
import { makeThreadLog } from "./log";
import { Sandbox, containerName, type RunningEngine } from "./sandbox";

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

			const deliver = (threadId: string, running: Running) =>
				Effect.gen(function* () {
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

					switch (decision.action) {
						case "none": {
							return;
						}
						case "turn_end": {
							yield* log.append(threadId, [
								{ type: "turn_end", payload: { consumed: decision.consumed } },
							]);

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
						// The quota brake lands in the next slice; until then a limit or paid usage
						// stops the thread rather than letting it run on.
						case "hold":
						case "stop_billing": {
							yield* finish(threadId, running, "failed", decision.reason);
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
