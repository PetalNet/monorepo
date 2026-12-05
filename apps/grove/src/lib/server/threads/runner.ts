import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, Schedule, Schema } from "effect";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { ThreadState } from "../../threads/schema";
import { decide, parseFrame, userMessageLine, type Billing } from "./engine";
import { makeThreadLog } from "./log";
import { Sandbox, containerName, type RunningEngine } from "./sandbox";

/**
 * Reads `closing` after an await, where a hold may have set it; TypeScript keeps the earlier
 * narrowing.
 */
const stillClosing = (running: { readonly closing: boolean }) => running.closing;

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
						-- Resume only a session the engine reported starting, not one whose launch failed.
						exists(select 1 from grove_thread_events e
							where e.thread_id = t.id and e.type = 'engine'
								and e.payload->>'type' = 'system' and e.payload->>'subtype' = 'init') as resume
					from grove_threads t join grove_engine_accounts a on a.id = t.account_id
					where t.state = 'queued' and a.billing_stopped_at is null order by t.created_at`,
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
			const unstartedOnAccount = SqlSchema.findAll({
				Request: Schema.String,
				Result: Schema.Struct({ id: Schema.String }),
				execute: (accountId) => sql`
					select id::text from grove_threads
					where account_id = ${accountId} and state in ('queued', 'held_quota')`,
			});
			const stoppedWithWorkspace = SqlSchema.findAll({
				Request: Schema.Void,
				Result: Schema.Struct({ id: Schema.String }),
				execute: () => sql`
					select t.id::text from grove_threads t where t.state = 'stopped'
						and not exists(select 1 from grove_thread_events e
							where e.thread_id = t.id and e.type = 'workspace_removed')`,
			});
			const inFlight = SqlSchema.findAll({
				Request: Schema.Void,
				Result: Schema.Struct({ id: Schema.String }),
				execute: () =>
					sql`select id::text from grove_threads where state in ('starting', 'running')`,
			});

			/** Stop an engine, then record why; the container is gone before the log says so. */
			const finish = (threadId: string, running: Running, state: ThreadState, reason: string) =>
				Effect.gen(function* () {
					running.closing = true;

					yield* running.engine?.stop ?? Effect.void;

					yield* log.append(threadId, [{ type: "engine_stopped", payload: { reason } }], {
						state,
						heldUntil: null,
						containerId: null,
					});
				});

			/** Every running engine on an account that is not already being stopped. */
			const liveOnAccount = (accountId: string) =>
				[...engines].filter(([, other]) => other.accountId === accountId && !other.closing);

			/**
			 * The quota brake: a limit holds the whole account, so every thread on it waits for the
			 * reset; none moves to another account. A thread held too often in a row fails instead.
			 */
			const hold = (threadId: string, running: Running, until: number, reason: string) =>
				Effect.gen(function* () {
					// Claim the whole account's engines before any await, so a sibling's rejection at
					// the same moment neither holds twice nor gets another message delivered.
					const group = liveOnAccount(running.accountId);

					if (!group.some(([id]) => id === threadId)) {
						return;
					}

					for (const [, other] of group) {
						other.closing = true;
					}

					const heldUntil = new Date(until).toISOString();

					yield* sql`
						update grove_engine_accounts
						set held_until = greatest(coalesce(held_until, ${heldUntil}::timestamptz), ${heldUntil}::timestamptz)
						where id = ${running.accountId}`;

					yield* Effect.forEach(
						group,
						([id, other]) =>
							Effect.gen(function* () {
								yield* other.engine?.stop ?? Effect.void;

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
							}).pipe(Effect.catchCause((cause) => Effect.logError("Grove hold", cause))),
						{ discard: true, concurrency: 1 },
					);
				});

			/**
			 * Paid usage is a hard stop that needs the account owner, never a hold: the whole account
			 * stops, including threads waiting to start, and stays stopped across restarts.
			 */
			const stopBilling = (running: Running, reason: string) =>
				Effect.gen(function* () {
					const group = liveOnAccount(running.accountId);

					for (const [, other] of group) {
						other.closing = true;
					}

					yield* sql`
						update grove_engine_accounts
						set billing_stopped_at = coalesce(billing_stopped_at, now()),
							billing_stop_reason = coalesce(billing_stop_reason, ${reason})
						where id = ${running.accountId}`;

					yield* Effect.forEach(
						group,
						([id, other]) =>
							finish(id, other, "stopped_billing", reason).pipe(
								Effect.catchCause((cause) => Effect.logError("Grove billing stop", cause)),
							),
						{ discard: true, concurrency: 1 },
					);

					const waiting = yield* unstartedOnAccount(running.accountId);

					yield* Effect.forEach(
						waiting,
						(row) =>
							log.append(
								row.id,
								[{ type: "engine_stopped", payload: { reason: `Account stopped: ${reason}` } }],
								(state) =>
									state === "queued" || state === "held_quota"
										? { state: "stopped_billing", heldUntil: null }
										: undefined,
							),
						{ discard: true, concurrency: 1 },
					);
				});

			/** At the reset, each held thread continues with a message recorded as its owner's. */
			const resumeHeld = Effect.gen(function* () {
				yield* sql`update grove_engine_accounts set held_until = null where held_until <= now()`;

				const due = yield* dueHeld(undefined);

				yield* Effect.forEach(
					// An engine still being removed would collide with its successor's container name.
					due.filter((row) => !engines.has(row.id)),
					(row) =>
						Effect.gen(function* () {
							// A prompt the hold cut off is sent again on resume; "continue" only when the
							// engine had taken in everything.
							const pending = yield* log.unconsumed(row.id);
							const nudge =
								pending.length > 0
									? []
									: [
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
										];

							// Claimed under the row lock: a thread stopped meanwhile stays stopped.
							yield* log.append(row.id, nudge, (state) =>
								state === "held_quota" ? { state: "queued", heldUntil: null } : undefined,
							);
						}),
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
						first && !running.closing ? { state: "running" } : {},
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
							// claude echoes the IDs of the messages a turn took in; when a result echoes
							// none, it took in everything delivered so far.
							const echoed =
								decision.consumed.length > 0
									? decision.consumed
									: (yield* log.unconsumed(threadId))
											.map((message) => message.messageId)
											.filter((id) => running.delivered.has(id));

							yield* log.append(threadId, [
								{ type: "turn_end", payload: { ok: decision.ok, consumed: echoed } },
							]);

							// The engine is already being stopped (held, failed or stopped): record
							// what it took in, so nothing is sent twice, and change nothing else.
							if (running.closing) {
								return;
							}

							// Anything not yet taken in, delivered or not, is the engine's next turn.
							yield* deliver(threadId, running);

							const pending = yield* log.unconsumed(threadId);

							if (pending.length > 0 || stillClosing(running)) {
								return;
							}

							running.closing = true;
							yield* log.append(threadId, [], { state: "idle" });
							yield* running.engine?.close ?? Effect.void;

							// A message that arrived while the turn ended found the thread still running:
							// queue it for a fresh engine.
							if ((yield* log.unconsumed(threadId)).length > 0) {
								yield* log.append(threadId, [], (state) =>
									state === "idle" ? { state: "queued" } : {},
								);
							}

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
						case "stop_billing": {
							yield* stopBilling(running, decision.reason);
						}
					}
				}).pipe(Effect.catchCause((cause) => Effect.logError("Grove engine frame", cause)));

			const onExit = (threadId: string, running: Running) => (code: number | null) =>
				Effect.gen(function* () {
					if (engines.get(threadId) === running) {
						engines.delete(threadId);
					}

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

					// Counted against the account's cap, and visible to a hold, from before the launch.
					engines.set(row.id, running);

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
								Effect.gen(function* () {
									engines.delete(row.id);

									yield* log.append(
										row.id,
										[{ type: "engine_failed", payload: { reason: error.message } }],
										{ state: "failed", containerId: null },
									);
								}),
							),
						);

					if (!engine) {
						return;
					}

					running.engine = engine;

					// Held or stopped while it launched: nothing stopped it then, so stop it now.
					if (running.closing) {
						yield* engine.stop;

						return;
					}

					yield* deliver(row.id, running);
				});

			const tick = Effect.gen(function* () {
				yield* resumeHeld;

				// Stop engines whose thread was stopped; deliver messages sent mid-turn.
				for (const [threadId, running] of engines) {
					if (running.closing) {
						continue;
					}

					const rows = yield* threadState(threadId);

					yield* rows[0]?.state === "stopped"
						? finish(threadId, running, "stopped", "Stopped by request")
						: deliver(threadId, running);
				}

				// A stopped thread is done for good: remove its workspace once its engine is gone.
				for (const row of yield* stoppedWithWorkspace(undefined)) {
					if (!engines.has(row.id) && (yield* sandbox.discard(row.id))) {
						yield* log.append(row.id, [{ type: "workspace_removed", payload: {} }]);
					}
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

			// The interrupted prompt counts as taken in, so a later message does not send it again;
			// the transcript shows the abort and the owner can ask again.
			yield* Effect.forEach(
				interrupted,
				(row) =>
					Effect.gen(function* () {
						const pending = yield* log.unconsumed(row.id);

						yield* log.append(
							row.id,
							[
								{
									type: "turn_aborted",
									payload: {
										reason: "Grove restarted; outcome unknown",
										consumed: pending.map((message) => message.messageId),
									},
								},
							],
							{ state: "idle", containerId: null },
						);
					}),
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
