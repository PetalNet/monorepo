import { renderEvent } from "../../threads/render";
import type { ThreadAttention, ThreadState } from "../../threads/schema";
import type { NewEvent } from "./log";

/** Bookkeeping events that say nothing about what the thread is doing. */
const quiet: ReadonlySet<string> = new Set([
	"thread_created",
	"user_message",
	"engine_started",
	"engine_exited",
	"turn_end",
]);

const MAX = 200;

/**
 * The one line a thread list shows for what a thread did last: its latest tool call, text, result
 * or brake, prefixed when a sub-agent (Claude's Task tool) did it. `undefined` when these events
 * change nothing.
 */
export const statusLine = (newEvents: readonly NewEvent[]): string | undefined => {
	for (const event of newEvents.toReversed()) {
		if (quiet.has(event.type)) {
			continue;
		}

		const line = renderEvent(event.type, event.payload).findLast(
			(candidate) =>
				candidate.text.trim() !== "" &&
				candidate.kind !== "user" &&
				// The engine's startup frame is metadata, not something the thread did.
				!(candidate.kind === "system" && event.type === "engine") &&
				!(candidate.kind === "tool" && candidate.text.startsWith("→")),
		);
		const text = line?.text.replaceAll(/\s+/g, " ").trim();

		if (!text) {
			continue;
		}

		const prefixed = line?.subAgent ? `Sub-agent · ${text}` : text;

		return prefixed.length > MAX ? `${prefixed.slice(0, MAX - 1)}…` : prefixed;
	}

	return undefined;
};

/** Whether a thread needs its person, is working, or is waiting on a limit or an error. */
export const attention = (state: ThreadState): ThreadAttention => {
	switch (state) {
		case "queued":
		case "starting":
		case "running": {
			return "working";
		}
		// The turn is over and the thread waits for the next message; a billing stop needs the
		// account's owner before anything runs on it again.
		case "idle":
		case "stopped_billing": {
			return "needs_you";
		}
		case "held_quota": {
			return "held";
		}
		case "failed": {
			return "error";
		}
		case "stopped": {
			return "none";
		}
	}
};
