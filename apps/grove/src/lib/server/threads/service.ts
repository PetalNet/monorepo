import * as PgClient from "@effect/sql-pg/PgClient";
import { and, asc, desc, eq, gt, sql as querySql } from "drizzle-orm";
import { Context, Data, Effect, Layer } from "effect";

import type {
	EngineAccounts,
	EngineAccountsConfig,
	MessageReceipt,
	ThreadCreate,
	ThreadEvents,
	ThreadEventsQuery,
	ThreadList,
	ThreadMessage,
	ThreadRef,
	ThreadSummary,
} from "../../threads/schema";
import {
	ActorAuthority,
	ActorDatabaseError,
	ActorDenied,
	ActorNotCurrent,
	CapabilityContainmentConflict,
	CurrentPrincipal,
	HomeOwnerUnbound,
	type AuthorityError,
} from "../actors/authority";
import { makeDatabase } from "../db/client";
import {
	grove_engine_accounts as accounts,
	grove_thread_events as events,
	grove_threads as threads,
} from "../db/tables";
import { makeThreadLog } from "./log";
import { attention } from "./status";

export class ThreadNotFound extends Data.TaggedError("ThreadNotFound")<{
	readonly message: string;
}> {}
export class ThreadConflict extends Data.TaggedError("ThreadConflict")<{
	readonly message: string;
}> {}
export class ThreadDatabaseError extends Data.TaggedError("ThreadDatabaseError")<{
	readonly cause: unknown;
}> {
	override get message() {
		return "The thread database is unavailable";
	}
}
export type ThreadError = AuthorityError | ThreadNotFound | ThreadConflict | ThreadDatabaseError;
type RequestEffect<A> = Effect.Effect<A, ThreadError, CurrentPrincipal>;

export interface ThreadServiceShape {
	readonly accounts: RequestEffect<EngineAccounts>;
	readonly create: (input: ThreadCreate) => RequestEffect<ThreadSummary>;
	readonly list: RequestEffect<ThreadList>;
	readonly events: (input: ThreadEventsQuery) => RequestEffect<ThreadEvents>;
	/** Queue a message: the runner delivers it mid-turn, or restarts an idle thread with it. */
	readonly message: (input: ThreadMessage) => RequestEffect<MessageReceipt>;
	readonly stop: (input: ThreadRef) => RequestEffect<ThreadSummary>;
}

/** @effect-expect-leaking CurrentPrincipal */
export class ThreadService extends Context.Service<ThreadService, ThreadServiceShape>()(
	"grove/ThreadService",
) {}

const publicErrors = [
	ActorDenied,
	ActorDatabaseError,
	ActorNotCurrent,
	HomeOwnerUnbound,
	CapabilityContainmentConflict,
	ThreadNotFound,
	ThreadConflict,
	ThreadDatabaseError,
];

/** Empty form fields mean "not set". */
const blankToNull = (value: string | undefined) =>
	value === undefined || value === "" ? null : value;

const unavailable = () => Effect.die("Thread data is unavailable during build");

export const ThreadServiceBuildLayer = Layer.succeed(ThreadService, {
	accounts: unavailable(),
	create: unavailable,
	list: unavailable(),
	events: unavailable,
	message: unavailable,
	stop: unavailable,
});

const summaryColumns = {
	threadId: threads.id,
	title: threads.title,
	accountId: threads.account_id,
	model: threads.model,
	repository: threads.repository,
	state: threads.state,
	heldUntil: threads.held_until,
	statusLine: threads.status_line,
	onBehalfOf: threads.on_behalf_of_actor_id,
	createdBy: threads.created_by_actor_id,
	lastSeq: threads.last_seq,
	createdAt: querySql<string>`${threads.created_at}::text`,
	updatedAt: querySql<string>`${threads.updated_at}::text`,
};

type SummaryRow = {
	readonly [K in keyof typeof summaryColumns]: K extends
		| "model"
		| "repository"
		| "heldUntil"
		| "statusLine"
		? string | null
		: string;
};

const toSummary = ({ createdBy: _createdBy, ...row }: SummaryRow): ThreadSummary => ({
	...row,
	state: row.state as ThreadSummary["state"],
	attention: attention(row.state as ThreadSummary["state"]),
	lastSeq: Number(row.lastSeq),
});

export const ThreadServiceLayer = (config: { readonly accounts: EngineAccountsConfig }) =>
	Layer.effect(
		ThreadService,
		Effect.gen(function* () {
			const sql = yield* PgClient.PgClient;
			const db = yield* makeDatabase(sql);
			const authority = yield* ActorAuthority;
			const log = yield* makeThreadLog;

			// The configured accounts are the source of truth for labels, volumes and caps; a hold
			// recorded by the brake survives a restart.
			yield* Effect.forEach(
				config.accounts,
				(account) => {
					const values = {
						label: account.label,
						engine: account.engine,
						billing: account.billing,
						config_volume: account.configVolume,
						max_running: account.maxRunning ?? 2,
					};

					return db
						.insert(accounts)
						.values({ id: account.id, ...values })
						.onConflictDoUpdate({ target: accounts.id, set: values });
				},
				{ discard: true, concurrency: 1 },
			).pipe(Effect.orDie);

			/** Authorize and name who the work is on behalf of: a person, or an agent's owner. */
			const actor = (operation: string) =>
				Effect.flatMap(CurrentPrincipal, (principal) =>
					principal.kind === "person" || principal.kind === "agent"
						? authority.authorizeActor(principal, operation).pipe(
								Effect.as({
									actorId: principal.actorId,
									onBehalfOf:
										principal.kind === "agent" ? principal.ownerPersonId : principal.actorId,
								}),
							)
						: Effect.fail(new ActorDenied({ reason: "An enrolled actor is required" })),
				);

			const guarded = <A, E>(effect: Effect.Effect<A, E, CurrentPrincipal>) =>
				effect.pipe(
					Effect.mapError((error): ThreadError =>
						publicErrors.some((type) => error instanceof type)
							? (error as ThreadError)
							: new ThreadDatabaseError({ cause: error }),
					),
				);

			const readSummary = (threadId: string) =>
				db
					.select(summaryColumns)
					.from(threads)
					.where(eq(threads.id, threadId))
					.pipe(Effect.map((rows) => rows.at(0)));

			/** Paid usage stopped the account: nothing more runs on it until its owner clears the stop. */
			const refuseBillingStopped = (accountId: string) =>
				Effect.gen(function* () {
					const account = (yield* db
						.select({ reason: accounts.billing_stop_reason, at: accounts.billing_stopped_at })
						.from(accounts)
						.where(eq(accounts.id, accountId))).at(0);

					if (account?.at) {
						return yield* new ThreadConflict({
							message: `Engine account ${accountId} is stopped for billing: ${account.reason ?? "paid usage"}`,
						});
					}
				});

			return {
				accounts: guarded(
					actor("thread.accounts").pipe(
						Effect.andThen(
							db
								.select({
									accountId: accounts.id,
									label: accounts.label,
									engine: accounts.engine,
									billing: accounts.billing,
									maxRunning: accounts.max_running,
									heldUntil: querySql<string | null>`${accounts.held_until}::text`,
								})
								.from(accounts)
								.orderBy(accounts.id),
						),
						Effect.map((rows) => ({
							accounts: rows.map((row) => ({
								...row,
								engine: row.engine as "claude" | "fake",
								billing: row.billing as "plan" | "api_key",
							})),
						})),
					),
				),

				create: (input) =>
					guarded(
						sql.withTransaction(
							Effect.gen(function* () {
								const who = yield* actor("thread.create");
								const threadId = input.threadId.toLowerCase();

								yield* sql.unsafe("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
									threadId,
								]);

								const existing = yield* readSummary(threadId);

								// A retried start returns the thread it already made.
								if (existing) {
									if (existing.createdBy !== who.actorId || existing.title !== input.title) {
										return yield* new ThreadConflict({
											message: "Thread ID was already used with different input",
										});
									}

									return toSummary(existing);
								}

								const account = (yield* db
									.select({ id: accounts.id })
									.from(accounts)
									.where(eq(accounts.id, input.accountId))).at(0);

								if (!account) {
									return yield* new ThreadNotFound({
										message: `Unknown engine account ${input.accountId}`,
									});
								}

								yield* refuseBillingStopped(account.id);

								yield* db.insert(threads).values({
									id: threadId,
									title: input.title,
									account_id: account.id,
									model: blankToNull(input.model),
									repository: blankToNull(input.repository),
									created_by_actor_id: who.actorId,
									on_behalf_of_actor_id: who.onBehalfOf,
									session_id: crypto.randomUUID(),
									last_seq: "2",
								});

								yield* db.insert(events).values([
									{
										thread_id: threadId,
										seq: "1",
										id: crypto.randomUUID(),
										type: "thread_created",
										payload: {
											accountId: account.id,
											model: blankToNull(input.model),
											repository: blankToNull(input.repository),
											createdBy: who.actorId,
											onBehalfOf: who.onBehalfOf,
										},
									},
									{
										thread_id: threadId,
										seq: "2",
										id: crypto.randomUUID(),
										type: "user_message",
										payload: {
											messageId: crypto.randomUUID(),
											text: input.prompt,
											from: who.actorId,
											onBehalfOf: who.onBehalfOf,
										},
									},
								]);

								const created = yield* readSummary(threadId);

								return created
									? toSummary(created)
									: yield* Effect.die("The thread vanished inside its own transaction");
							}),
						),
					),

				list: guarded(
					actor("thread.list").pipe(
						Effect.andThen(
							db.select(summaryColumns).from(threads).orderBy(desc(threads.created_at)).limit(200),
						),
						Effect.map((rows) => ({ threads: rows.map(toSummary) })),
					),
				),

				events: (input) =>
					guarded(
						Effect.gen(function* () {
							yield* actor("thread.events");
							const thread = yield* readSummary(input.threadId);

							if (!thread) {
								return yield* new ThreadNotFound({ message: "Unknown thread" });
							}

							const rows = yield* db
								.select({
									seq: events.seq,
									type: events.type,
									payload: events.payload,
									createdAt: querySql<string>`${events.created_at}::text`,
								})
								.from(events)
								.where(
									and(eq(events.thread_id, input.threadId), gt(events.seq, input.after ?? "0")),
								)
								.orderBy(asc(events.seq))
								.limit(1000);

							return {
								thread: toSummary(thread),
								events: rows.map((row) => ({ ...row, seq: Number(row.seq) })),
							};
						}),
					),

				message: (input) =>
					guarded(
						Effect.gen(function* () {
							const who = yield* actor("thread.message");
							const thread = yield* readSummary(input.threadId);

							if (!thread) {
								return yield* new ThreadNotFound({ message: "Unknown thread" });
							}

							yield* refuseBillingStopped(thread.accountId);

							const messageId = crypto.randomUUID();
							// The state is read under the append's row lock, so a turn ending or a stop at
							// the same moment cannot strand the message or revive a stopped thread.
							const appended = yield* log.append(
								input.threadId,
								[
									{
										type: "user_message",
										payload: {
											messageId,
											text: input.text,
											from: who.actorId,
											onBehalfOf: who.onBehalfOf,
										},
									},
								],
								(state) => {
									if (state === "stopped" || state === "stopped_billing") {
										return undefined;
									}

									// An idle or failed thread runs again; a running one gets it mid-turn.
									return state === "idle" || state === "failed" ? { state: "queued" } : {};
								},
							);

							if (appended && !appended.appended) {
								return yield* new ThreadConflict({
									message: `The thread is ${appended.previousState}`,
								});
							}

							return { threadId: input.threadId, messageId };
						}),
					),

				stop: (input) =>
					guarded(
						Effect.gen(function* () {
							const who = yield* actor("thread.stop");
							const appended = yield* log.append(
								input.threadId,
								[{ type: "stop_requested", payload: { by: who.actorId } }],
								{ state: "stopped" },
							);

							if (!appended) {
								return yield* new ThreadNotFound({ message: "Unknown thread" });
							}

							const thread = yield* readSummary(input.threadId);

							return thread
								? toSummary(thread)
								: yield* Effect.die("The thread vanished after stopping");
						}),
					),
			};
		}),
	);
