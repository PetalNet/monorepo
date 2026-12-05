/**
 * A fake `claude` that replays scripted stream-json turns, so the quota brake can be tested without
 * burning a real limit. It runs inside the same sandbox container a real engine does.
 *
 * Provenance of the frames: `system/init`, `command_lifecycle` and the error `result` are trimmed
 * from a real Claude Code 2.1.337 run recorded on 2026-12-05 (not signed in, so its only turn was
 * an authentication failure). The working turns and every `rate_limit_event` are synthesized from
 * the Agent SDK's documented shapes: a recording of a real rejection needs a signed-in account at
 * its limit. `"$RESET"` is replaced with now plus `resetInSeconds` when the frame is sent.
 *
 * Three frames script the engine rather than being sent: `fake_sleep` waits `ms`, `fake_exit` exits
 * with `code`, and a `result` with `fake_no_echo` names no user messages.
 */

type Turn = readonly Record<string, unknown>[];

export interface FakeScenario {
	/** Turns played in order, one per user message, on a fresh session. */
	readonly first: readonly Turn[];
	/** Turns played after `--resume`. */
	readonly resumed: readonly Turn[];
}

const init = {
	type: "system",
	subtype: "init",
	cwd: "/workspace",
	tools: ["Task", "Bash", "Edit", "Read", "Write", "WebFetch", "WebSearch"],
	mcp_servers: [],
	model: "claude-opus-5-5",
	permissionMode: "bypassPermissions",
	apiKeySource: "none",
	claude_code_version: "2.1.337",
	output_style: "default",
	served_by_anthropic: true,
};

/** `parent` is the Task tool call a sub-agent's frames belong to; null for the main agent. */
const text = (value: string, parent: string | null = null) => ({
	type: "assistant",
	message: {
		role: "assistant",
		type: "message",
		model: "claude-opus-5-5",
		content: [{ type: "text", text: value }],
	},
	parent_tool_use_id: parent,
});

const toolUse = (
	id: string,
	command: string,
	parent: string | null = null,
	name = "Bash",
	input: Record<string, unknown> = { command },
) => ({
	type: "assistant",
	message: {
		role: "assistant",
		type: "message",
		model: "claude-opus-5-5",
		content: [{ type: "tool_use", id, name, input }],
	},
	parent_tool_use_id: parent,
});

const toolResult = (id: string, content: string, parent: string | null = null) => ({
	type: "user",
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
	parent_tool_use_id: parent,
});

const rateLimit = (info: Record<string, unknown>) => ({
	type: "rate_limit_event",
	rate_limit_info: info,
});

const result = (fields: Record<string, unknown>) => ({
	type: "result",
	subtype: "success",
	is_error: false,
	num_turns: 1,
	duration_ms: 1200,
	duration_api_ms: 1100,
	total_cost_usd: 0.04,
	permission_denials: [],
	terminal_reason: "completed",
	...fields,
});

export const fakeScenarios = {
	/** Works, gets rejected at the five-hour limit, and finishes after `--resume`. */
	"rate-limit": {
		first: [
			[
				init,
				text("I'll look at the repository first."),
				toolUse("toolu_fake_1", "ls"),
				toolResult("toolu_fake_1", "README.md\npackage.json\nsrc"),
				rateLimit({ status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.92 }),
				text("Reading the README next."),
				rateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: "$RESET" }),
				result({
					is_error: true,
					api_error_status: 429,
					terminal_reason: "api_error",
					result: "Claude usage limit reached.",
				}),
			],
		],
		resumed: [
			[
				init,
				text("Continuing after the reset: the README describes the project."),
				result({ result: "Done." }),
			],
		],
	},
	/** Goes onto paid overage, which must stop the thread for good. */
	overage: {
		first: [
			[
				init,
				text("Starting."),
				rateLimit({
					status: "allowed",
					rateLimitType: "overage",
					overageStatus: "allowed",
					resetsAt: "$RESET",
				}),
				text("Still working on paid usage."),
				result({ result: "Done." }),
			],
		],
		resumed: [],
	},
	/** Hands work to a sub-agent (Claude's Task tool), whose frames carry its call's ID. */
	"sub-agent": {
		first: [
			[
				init,
				text("I'll ask a sub-agent to survey the repository."),
				toolUse("toolu_fake_task", "", null, "Task", {
					description: "Survey the repository",
					prompt: "List the top-level files.",
				}),
				text("Listing the top level.", "toolu_fake_task"),
				toolUse("toolu_fake_sub_ls", "ls", "toolu_fake_task"),
				toolResult("toolu_fake_sub_ls", "README.md\npackage.json", "toolu_fake_task"),
				toolResult("toolu_fake_task", "Two files: README.md and package.json."),
				text("The sub-agent found two files."),
				result({ result: "Surveyed." }),
			],
		],
		resumed: [[init, text("Resumed."), result({ result: "Resumed." })]],
	},
	/** A turn that ends normally; later turns echo. */
	echo: {
		first: [[init, text("Hello from the fake engine."), result({ result: "Hello." })]],
		resumed: [[init, text("Resumed."), result({ result: "Resumed." })]],
	},
	/** Works for a long time, so other threads can act on the account meanwhile. */
	slow: {
		first: [[init, text("Working on it."), { type: "fake_sleep", ms: 60_000 }, result({})]],
		resumed: [[init, text("Picked up where I left off."), result({ result: "Done." })]],
	},
	/** Rejected at the limit on every run, so the brake must give up. */
	"always-limited": {
		first: [
			[init, rateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: "$RESET" })],
		],
		resumed: [
			[init, rateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: "$RESET" })],
		],
	},
	/** Dies before it reports a session, as a launch that never got going does. */
	crash: {
		first: [[{ type: "fake_exit", code: 1 }]],
		resumed: [[{ type: "fake_exit", code: 1 }]],
	},
	/** Ends its turn without naming the messages it took in. */
	"no-echo": {
		first: [[init, text("Done."), result({ fake_no_echo: true })]],
		resumed: [],
	},
	/** Authenticated with an API key: a plan thread must refuse it. */
	"api-key": {
		first: [[{ ...init, apiKeySource: "ANTHROPIC_API_KEY" }, text("Hi."), result({})]],
		resumed: [],
	},
} satisfies Record<string, FakeScenario>;

export type FakeScenarioName = keyof typeof fakeScenarios;

export const isFakeScenario = (name: string): name is FakeScenarioName =>
	Object.hasOwn(fakeScenarios, name);

/**
 * The engine program, run as `node -e <source> <scenario JSON> <session> <resume> <resetIn>`. Plain
 * JavaScript so it runs in any image with Node and needs no bind mount.
 */
const fakeEngineSource = String.raw`
const [scenarioJson, sessionId, resume, resetIn] = process.argv.slice(1);
const scenario = JSON.parse(scenarioJson);
const turns = resume === "1" ? scenario.resumed : scenario.first;
const pending = [];
let next = 0;
let busy = false;
let buffer = "";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const stamp = (frame) => {
	const json = JSON.stringify(frame).replaceAll('"$RESET"', String(Math.floor(Date.now() / 1000) + Number(resetIn)));
	return { ...JSON.parse(json), session_id: sessionId, uuid: crypto.randomUUID() };
};
const play = async () => {
	if (busy) return;
	busy = true;
	while (pending.length > 0) {
		const taken = pending.splice(0);
		const turn = turns[next++] ?? [
			{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "The fake engine has no more scripted turns." }] }, parent_tool_use_id: null },
			{ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "No more turns." },
		];
		for (const frame of turn) {
			await sleep(40);
			if (frame.type === "fake_sleep") {
				await sleep(frame.ms);
				continue;
			}
			if (frame.type === "fake_exit") process.exit(frame.code);
			const { fake_no_echo, ...sent } = stamp(frame);
			if (sent.type === "result") {
				// Messages sent mid-turn are taken in by this turn, as claude does.
				taken.push(...pending.splice(0));
				if (!fake_no_echo) {
					sent.user_message_uuid = taken.at(-1);
					sent.user_message_uuids = taken;
				}
			}
			write(sent);
		}
	}
	busy = false;
};
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		if (line.trim() === "") continue;
		const message = JSON.parse(line);
		if (message.type === "user") pending.push(message.uuid);
	}
	void play();
});
process.stdin.on("end", async () => {
	while (busy) await sleep(20);
	process.exit(0);
});
`;

export const fakeEngineArgs = (input: {
	readonly scenario: FakeScenarioName;
	readonly sessionId: string;
	readonly resume: boolean;
	readonly resetInSeconds: number;
}) => [
	"node",
	"-e",
	fakeEngineSource,
	JSON.stringify(fakeScenarios[input.scenario]),
	input.sessionId,
	input.resume ? "1" : "0",
	String(input.resetInSeconds),
];
