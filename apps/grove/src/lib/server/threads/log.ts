import * as PgClient from "@effect/sql-pg/PgClient";
import { eq, sql as querySql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import * as SqlSchema from "effect/sql/SqlSchema";

import type { ThreadState } from "../../threads/schema";
import { makeDatabase } from "../db/client";
import { grove_thread_events as events, grove_threads as threads } from "../db/tables";

export interface NewEvent {
	readonly type: string;
	readonly payload: unknown;
}

export interface Projection {
	readonly state?: ThreadState;
	readonly heldUntil?: string | null;
	readonly containerId?: string | null;
}

/** States no append leaves: a stopped thread stays stopped whatever its engine writes after. */
const terminal: ReadonlySet<ThreadState> = new Set(["stopped", "stopped_billing"]);

/**
 * The only writer of a thread's log. Each append locks the thread row, numbers the events after the
 * last one, and updates the projection in the same transaction, so the state shown always matches
 * the log. A projection given as a function decides from the locked state; returning `undefined`
 * refuses the append, which then writes nothing.
 */
export const makeThreadLog = Effect.gen(function* () {
	const sql = yield* PgClient.PgClient;
	const db = yield* makeDatabase(sql);

	const append = (
		threadId: string,
		newEvents: readonly NewEvent[],
		decide: Projection | ((state: ThreadState) => Projection | undefined) = {},
	) =>
		sql.withTransaction(
			Effect.gen(function* () {
				const row = (yield* db
					.select({ lastSeq: threads.last_seq, state: threads.state })
					.from(threads)
					.where(eq(threads.id, threadId))
					.for("update")).at(0);

				if (!row) {
					return undefined;
				}

				const previousState = row.state as ThreadState;
				const decided = typeof decide === "function" ? decide(previousState) : decide;

				if (!decided) {
					return { previousState, lastSeq: Number(row.lastSeq), appended: false };
				}

				const projection =
					terminal.has(previousState) && decided.state !== undefined
						? { ...decided, state: undefined }
						: decided;

				let seq = Number(row.lastSeq);
				const values = newEvents.map((event) => {
					seq += 1;

					return {
						thread_id: threadId,
						seq: String(seq),
						id: crypto.randomUUID(),
						type: event.type,
						payload: event.payload,
					};
				});

				if (values.length > 0) {
					yield* db.insert(events).values(values);
				}

				yield* db
					.update(threads)
					.set({
						last_seq: String(seq),
						updated_at: querySql`now()`,
						...(projection.state === undefined ? {} : { state: projection.state }),
						...(projection.heldUntil === undefined ? {} : { held_until: projection.heldUntil }),
						...(projection.containerId === undefined
							? {}
							: { container_id: projection.containerId }),
					})
					.where(eq(threads.id, threadId));

				return { previousState, lastSeq: seq, appended: true };
			}),
		);

	const userMessages = SqlSchema.findAll({
		Request: Schema.String,
		Result: Schema.Struct({ message_id: Schema.String, text: Schema.String }),
		execute: (threadId) => sql`
			select payload->>'messageId' as message_id, payload->>'text' as text
			from grove_thread_events where thread_id = ${threadId} and type = 'user_message'
			order by seq`,
	});
	const consumedIds = SqlSchema.findAll({
		Request: Schema.String,
		Result: Schema.Struct({ id: Schema.String }),
		execute: (threadId) => sql`
			select jsonb_array_elements_text(payload->'consumed') as id
			from grove_thread_events where thread_id = ${threadId} and type in ('turn_end', 'turn_aborted')`,
	});

	/** Messages the engine has not yet confirmed taking in, oldest first. */
	const unconsumed = (threadId: string) =>
		Effect.gen(function* () {
			const messages = yield* userMessages(threadId);
			const taken = new Set((yield* consumedIds(threadId)).map((row) => row.id));

			return messages
				.filter((row) => !taken.has(row.message_id))
				.map((row) => ({ messageId: row.message_id, text: row.text }));
		});

	return { append, unconsumed };
});
