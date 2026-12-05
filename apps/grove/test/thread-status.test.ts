import { expect, it } from "vitest";

import { statusLine } from "../src/lib/server/threads/status";

const engine = (payload: unknown) => ({ type: "engine", payload });
const assistant = (...content: unknown[]) =>
	engine({ type: "assistant", message: { content }, parent_tool_use_id: null });

it("keeps the engine's startup frame out of the status line", () => {
	expect(
		statusLine([
			engine({
				type: "system",
				subtype: "init",
				claude_code_version: "2.1.337",
				model: "opus",
				apiKeySource: "none",
			}),
		]),
	).toBeUndefined();

	// Grove's own system lines, such as why the engine stopped, still count.
	expect(statusLine([{ type: "engine_stopped", payload: { reason: "Out of credit" } }])).toBe(
		"engine stopped: Out of credit",
	);
});

it("skips an empty last line for the line before it in the same event", () => {
	expect(
		statusLine([
			assistant(
				{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
				{
					type: "text",
					text: "\n",
				},
			),
		]),
	).toBe('Bash {"command":"ls"}');
});

it("skips tool results but not assistant text that starts with an arrow", () => {
	expect(statusLine([assistant({ type: "text", text: "→ next, the tests" })])).toBe(
		"→ next, the tests",
	);

	expect(
		statusLine([
			assistant({ type: "text", text: "Listing." }),
			engine({
				type: "user",
				message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] },
				parent_tool_use_id: null,
			}),
		]),
	).toBe("Listing.");
});
