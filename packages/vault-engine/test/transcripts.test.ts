import { mkdir, utimes } from "node:fs/promises";
import path from "node:path";

import { describe, expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { Vault } from "../src/engine.ts";
import { recallPassages, reindex, transcriptIndexPath } from "../src/recall.ts";
import {
	TranscriptSource,
	collectTranscripts,
	ingestTranscripts,
	redactTranscripts,
	reindexTranscripts,
	writeTranscript,
} from "../src/transcripts.ts";
import { readText, remove, state, tempDir, test, writeText } from "./tools.ts";

// Built at run time, so this file holds no token shape a scanner would flag.
const TOKEN = ["ghp", "_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join("");
const IMAGE = `data:image/png;base64,${"iVBORw0KGgo".repeat(40)}`;

const line = (record: object) => JSON.stringify(record);
const session = [
	line({ type: "custom-title", customTitle: "Janet" }),
	line({
		type: "user",
		uuid: "u1",
		timestamp: "2026-11-28T03:04:40.000Z",
		cwd: "/home/agent",
		message: { content: "Eli: go ahead with the Synapse state compression" },
	}),
	line({
		type: "assistant",
		uuid: "a1",
		timestamp: "2026-11-28T03:04:48.405Z",
		cwd: "/home/agent",
		message: {
			content: [
				{ type: "thinking", thinking: "private reasoning" },
				{ type: "text", text: "Starting the compressor pass." },
				{
					type: "tool_use",
					name: "Bash",
					input: { command: "ssh dot14 'nohup ~/synapse-compress/run.sh &'" },
				},
			],
		},
	}),
	line({
		type: "user",
		uuid: "r1",
		timestamp: "2026-11-28T05:16:07.879Z",
		cwd: "/home/agent",
		message: {
			content: [
				{
					type: "tool_result",
					content: [
						{
							type: "text",
							text: `synapse_auto_compressor finished\nexit 0\n${"x ".repeat(2000)}`,
						},
						{ type: "image", source: { data: "AAAA" } },
					],
				},
			],
		},
	}),
	line({
		type: "user",
		uuid: "s1",
		timestamp: "2026-11-28T05:20:00.000Z",
		cwd: "/home/agent",
		message: { content: `the token is ${TOKEN} and the screenshot ${IMAGE}` },
	}),
	line({
		type: "user",
		uuid: "z1",
		timestamp: "2026-11-28T05:21:00.000Z",
		cwd: "/home/agent",
		message: { content: "notes on the Zebra-Works camera rollout" },
	}),
	line({
		type: "user",
		uuid: "c1",
		timestamp: "2026-11-28T05:22:00.000Z",
		isCompactSummary: true,
		message: { content: "This session is being continued from a previous conversation" },
	}),
	line({
		type: "assistant",
		uuid: "a2",
		timestamp: "2026-11-29T10:00:00.000Z",
		cwd: "/home/agent/zebra",
		message: { content: [{ type: "text", text: "inside the denied checkout" }] },
	}),
	line({
		type: "assistant",
		uuid: "v1",
		timestamp: "2026-11-28T05:23:00.000Z",
		message: {
			content: [
				{
					type: "tool_use",
					id: "toolu_read",
					name: "Read",
					input: { file_path: "/srv/zebra/notes.md" },
				},
				{ type: "tool_use", id: "toolu_vault", name: "Bash", input: { command: `echo ${TOKEN}` } },
			],
		},
	}),
	line({
		type: "user",
		uuid: "v2",
		timestamp: "2026-11-28T05:23:01.000Z",
		message: {
			content: [
				{ type: "tool_result", tool_use_id: "toolu_read", content: "camera rollout plan" },
				{ type: "tool_result", tool_use_id: "toolu_vault", content: "bare-looking-output" },
			],
		},
	}),
	line({
		type: "user",
		uuid: "k1",
		timestamp: "2026-11-28T05:24:00.000Z",
		message: { content: `${"padding ".repeat(600)} ${TOKEN}` },
	}),
	"{ not json",
].join("\n");

// A forked session copies the history it came from under the same message IDs.
const fork = [
	line({
		type: "assistant",
		uuid: "a1",
		timestamp: "2026-11-28T03:04:48.405Z",
		message: { content: [{ type: "text", text: "Starting the compressor pass." }] },
	}),
	line({
		type: "assistant",
		uuid: "f1",
		timestamp: "2026-11-28T06:00:00.000Z",
		message: { content: [{ type: "text", text: "Fork reply." }] },
	}),
	line({
		type: "assistant",
		uuid: "f2",
		timestamp: "2026-11-29T01:00:00.000Z",
		message: { content: [{ type: "text", text: "Still being written today." }] },
	}),
].join("\n");

const decode = Schema.decodeEffect(Schema.Array(Schema.fromJsonString(TranscriptSource)));

describe("transcripts", () => {
	test("collects Codex response items once and filters calls, results and turn directories", () =>
		Effect.gen(function* () {
			const dir = yield* tempDir;
			const out = path.join(dir, "manifest");
			const row = (type: string, payload: object) =>
				line({ timestamp: "2026-11-28T12:10:00.000Z", type, payload });
			const message = (text: string) =>
				row("response_item", {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text }],
				});

			yield* writeText(
				path.join(dir, "rollout-example.jsonl"),
				[
					row("session_meta", { cwd: "/zebra" }),
					message("hidden"),
					row("turn_context", { cwd: "/lab" }),
					message("usable"),
					message("<environment_context>not speech</environment_context>"),
					row("response_item", { type: "function_call_output", output: "orphan", call_id: "b" }),
					row("event_msg", { type: "user_message", message: "usable" }),
					row("response_item", {
						type: "function_call",
						name: "lookup",
						arguments: TOKEN,
						call_id: "a",
					}),
					row("response_item", { type: "function_call_output", output: "unmarked", call_id: "a" }),
				].join("\n"),
			);

			const report = yield* collectTranscripts([dir], out, ["zebra"], { today: "2026-11-29" });

			expect(report).toMatchObject({ denied: 1, refused: 3, sources: 1 });
			const [source] = yield* decode([(yield* readText(out)).trim()]);

			expect(source && Object.values(source.passages)).toEqual(["12:10:00 user: usable"]);
		}));

	test("collects redacted, deduplicated passages and ingests them once into a private tier", () =>
		Effect.gen(function* () {
			const dir = yield* tempDir;
			const projects = path.join(dir, "projects");
			const out = path.join(dir, "manifest.jsonl");

			yield* Effect.promise(() => mkdir(path.join(projects, "-home-agent"), { recursive: true }));
			yield* Effect.promise(() => mkdir(path.join(projects, "-a-fork"), { recursive: true }));
			yield* writeText(path.join(projects, "-home-agent", "291069fa-main.jsonl"), session);
			// The fork's folder sorts first, but it is younger: the main session keeps the copied message.
			yield* writeText(path.join(projects, "-a-fork", "7c2e9a41-fork.jsonl"), fork);

			yield* Effect.promise(() =>
				utimes(path.join(projects, "-a-fork", "7c2e9a41-fork.jsonl"), new Date(), new Date()),
			);

			yield* Effect.promise(() =>
				utimes(path.join(projects, "-home-agent", "291069fa-main.jsonl"), 0, 0),
			);

			const report = yield* collectTranscripts([projects], out, ["zebra"], {
				today: "2026-11-29",
			});
			const manifest = yield* readText(out);
			const sources = yield* decode(manifest.split("\n").filter(Boolean));
			const text = sources.flatMap((source) => Object.values(source.passages)).join("\n");

			// Denied: the Zebra line, the line from the denied checkout, the Read of a denied path and its
			// result. Refused: the line holding a token, the call that echoes one, its result, and the
			// long line whose token sits past the cap. The 11-29 day is still open.
			expect(report).toMatchObject({
				files: 2,
				duplicates: 1,
				denied: 4,
				refused: 4,
				open: 1,
			});

			expect(sources.map((source) => source.title)).toEqual([
				"Transcript 2026-11-28 session 291069fa",
				"Transcript 2026-11-28 session 7c2e9a41",
			]);

			expect(text).toContain("03:04:48 call Bash: ssh dot14 'nohup ~/synapse-compress/run.sh &'");
			expect(text).toContain("05:16:07 result: synapse_auto_compressor finished\nexit 0");
			expect(text).toContain("characters cut]");

			for (const absent of [
				TOKEN,
				"iVBORw0KGgo",
				"Zebra",
				"denied checkout",
				"private reasoning",
				"continued from",
				"the token is",
				"camera rollout",
				"bare-looking-output",
				"padding",
				"Still being written",
			]) {
				expect(text).not.toContain(absent);
			}

			expect(sources[0]?.headings?.["t1"]).toBe("291069fa 2026-11-28T03:04:40.000Z");
			expect(sources[0]?.captured).toBe("2026-11-28T03:04:40.000Z");

			const first = yield* ingestTranscripts(sources);
			const again = yield* ingestTranscripts(sources);

			expect(first).toMatchObject({ sources: 2, present: 0, refused: [] });
			expect(again).toMatchObject({ sources: 0, passages: 0, present: 2, changed: [] });

			// Notes an ingest wrote but did not get to index (it died, or the disk filled) are
			// indexed by the next run.
			yield* remove(transcriptIndexPath((yield* Vault).root));
			yield* ingestTranscripts(sources);
			expect(yield* recallPassages("synapse_auto_compressor")).toHaveLength(1);

			// A source whose passages differ from the vault's is named, never rewritten.
			const grown = sources.map((source, index) =>
				index === 0 ? { ...source, passages: { ...source.passages, t9: "later text" } } : source,
			);

			expect(yield* ingestTranscripts(grown)).toMatchObject({
				sources: 0,
				changed: [sources[0]?.id],
			});

			// Transcripts never enter the repo; they live in the transcript store and its own index,
			// which rebuilding the claim index leaves alone.
			expect((yield* state("personal")).sources).toEqual({});
			expect(yield* (yield* Vault).history("personal")).toEqual([]);

			yield* reindex;

			const [hit] = yield* recallPassages("synapse_auto_compressor");

			expect(hit).toMatchObject({ tier: "personal", kind: "transcript" });
			expect(hit?.text).toContain("synapse_auto_compressor finished");

			expect(yield* reindexTranscripts).toEqual({ sources: 2, passages: first.passages });
			expect((yield* recallPassages("synapse_auto_compressor"))[0]).toEqual(hit);
		}));

	test("splits a long day into parts and never cuts a passage past its size", () =>
		Effect.gen(function* () {
			const dir = yield* tempDir;
			const out = path.join(dir, "manifest.jsonl");
			const records = Array.from({ length: 30 }, (_, index) =>
				line({
					type: "assistant",
					uuid: `m${String(index)}`,
					timestamp: `2026-11-20T10:${String(index).padStart(2, "0")}:00.000Z`,
					message: {
						content: [{ type: "text", text: `step ${String(index)} ${"word ".repeat(30)}` }],
					},
				}),
			);

			yield* writeText(path.join(dir, "long.jsonl"), records.join("\n"));

			const limits = {
				chunkChars: 400,
				perSource: 3,
				userChars: 4000,
				callChars: 1200,
				resultChars: 1000,
			};
			const report = yield* collectTranscripts([dir], out, [], { limits, today: "2026-12-01" });
			const sources = yield* decode((yield* readText(out)).split("\n").filter(Boolean));
			const passages = sources.flatMap((source) => Object.values(source.passages));

			expect(report.sources).toBe(sources.length);
			expect(sources.length).toBeGreaterThan(1);
			expect(sources[1]?.title).toBe("Transcript 2026-11-20 session long part 2");
			expect(new Set(sources.map((source) => source.id)).size).toBe(sources.length);
			expect(passages.every((text) => text.length <= 400)).toBe(true);
			expect(passages.join("\n")).toMatch(/step 0 [\s\S]*step 29 /);
		}));

	test("drops a passage the scan flags only once its lines are joined", () =>
		Effect.gen(function* () {
			const dir = yield* tempDir;
			const out = path.join(dir, "manifest.jsonl");
			const said = (uuid: string, minute: string, text: string) =>
				line({
					type: "assistant",
					uuid,
					timestamp: `2026-11-20T10:${minute}:00.000Z`,
					message: { content: [{ type: "text", text }] },
				});

			yield* writeText(
				path.join(dir, "joined.jsonl"),
				[said("j1", "00", "first half"), said("j2", "01", "second half")].join("\n"),
			);

			// Stands in for a known value that spans a line break.
			const scan = (texts: Iterable<string>) =>
				[...texts].some((text) => /half\n.*second/.test(text)) ? ["known-secret"] : [];
			const report = yield* collectTranscripts([dir], out, [], { scan, today: "2026-12-01" });

			expect(report).toMatchObject({ refused: 0, passagesRefused: 1, sources: 0, passages: 0 });
			expect(yield* readText(out)).toBe("");
		}));

	// Built at run time, so this file holds no password a scanner would flag.
	const PASSWORD = ["Rk4m", "Wz8q"].join("");
	const leaky = [
		"07:01:02 user: make the account",
		`07:01:09 assistant: Done. Temp password for it: \`${PASSWORD}\``,
		"it expires tomorrow",
		"07:01:15 call Bash: curl -s https://auth.example/api/users",
	].join("\n");

	test("ingest stores a flagged passage redacted instead of refusing its source", () =>
		Effect.gen(function* () {
			const source = {
				id: "doc-aaaaaaaaaaaaaaa1",
				kind: "transcript" as const,
				title: "Transcript 2026-07-01 session 12345678",
				origin: "~/.claude/projects/x/12345678.jsonl",
				sourceType: "PRIMARY" as const,
				captured: "2026-07-01T07:01:02.000Z",
				passages: { t1: leaky, t2: "07:05:00 user: thanks" },
			};
			const report = yield* ingestTranscripts([source]);

			expect(report).toMatchObject({
				sources: 1,
				refused: [],
				redacted: { sources: 1, passages: 1, entries: 1, rules: { "prose-password": 1 } },
			});

			// A rerun matches the stored, redacted passages: nothing is named as changed.
			expect(yield* ingestTranscripts([source])).toMatchObject({
				present: 1,
				changed: [],
				redacted: { sources: 0, passages: 0 },
			});

			const hits = yield* recallPassages("account expires temp password");

			expect(hits.map((hit) => hit.passage)).toEqual(["t1"]);
			expect(JSON.stringify(hits)).not.toContain(PASSWORD);

			// The flagged entry goes whole, its continuation line too; its time and its neighbours stay.
			expect(hits[0]?.text).toBe(
				[
					"07:01:02 user: make the account",
					"07:01:09 [REDACTED:prose-password]",
					"07:01:15 call Bash: curl -s https://auth.example/api/users",
				].join("\n"),
			);
		}));

	test("redact rewrites what the store already holds and rebuilds its index", () =>
		Effect.gen(function* () {
			const vault = yield* Vault;
			const clean = {
				id: "doc-aaaaaaaaaaaaaaa2",
				kind: "transcript" as const,
				title: "Transcript 2026-07-02 session 87654321",
				sourceType: "PRIMARY" as const,
				captured: "2026-07-02T07:00:00.000Z",
				status: "active" as const,
				passages: { t1: "07:00:00 user: ordinary account work" },
				agent: "janet",
			};

			// Written before the rule that flags it existed.
			yield* writeTranscript(vault.root, "personal", {
				...clean,
				id: "doc-aaaaaaaaaaaaaaa3",
				passages: { t1: leaky },
			});

			yield* writeTranscript(vault.root, "personal", clean);
			yield* reindexTranscripts;
			expect(JSON.stringify(yield* recallPassages("temp password"))).toContain(PASSWORD);

			expect(yield* redactTranscripts).toEqual({
				notes: 2,
				sources: 1,
				passages: 1,
				entries: 1,
				rules: { "prose-password": 1 },
			});

			const stored = yield* readText(
				vault.root,
				"transcripts",
				"personal",
				"doc-aaaaaaaaaaaaaaa3.md",
			);

			expect(stored).not.toContain(PASSWORD);
			expect(stored).toContain("07:01:09 [REDACTED:prose-password]");

			expect(JSON.stringify(yield* recallPassages("temp password account"))).not.toContain(
				PASSWORD,
			);

			expect((yield* recallPassages("ordinary"))[0]?.source).toBe("doc-aaaaaaaaaaaaaaa2");
			// A second run finds nothing left.
			expect(yield* redactTranscripts).toMatchObject({ notes: 2, sources: 0 });
		}));
});
