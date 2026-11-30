import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { Effect, Schema } from "effect";

import { Vault } from "./engine.ts";
import type { NewSource } from "./engine.ts";
import { Source } from "./schema.ts";
import type { Tier } from "./schema.ts";
import { redactSecrets, secretRules } from "./secrets.ts";

/**
 * Agent session transcripts (Claude Code `.jsonl` files) as recallable episodes. `collect` runs on
 * the host that holds the transcripts and writes a manifest with one source per session and UTC
 * day, already redacted and filtered, so unfiltered text never leaves that host. `ingest` writes
 * the manifest into a private tier on the vault host; sources already in the vault are left alone,
 * so a rerun over the same (frozen) transcripts adds nothing.
 */

const {
	agent: _agent,
	status: _status,
	replacedBy: _replaced,
	reason: _reason,
	...fields
} = Source.fields;
/** One line of a transcript manifest: a source as `ingest` writes it. */
export const TranscriptSource = Schema.Struct(fields);

export interface TranscriptLimits {
	/** Characters a passage holds before the next line starts a new one. */
	readonly chunkChars: number;
	/** Passages one source holds before the day continues in a new part. */
	readonly perSource: number;
	readonly userChars: number;
	readonly callChars: number;
	readonly resultChars: number;
}

const LIMITS: TranscriptLimits = {
	chunkChars: 1500,
	perSource: 250,
	userChars: 4000,
	callChars: 1200,
	resultChars: 1000,
};

export interface CollectTranscriptsReport {
	files: number;
	sources: number;
	passages: number;
	/** Messages seen again in a forked or resumed session's file. */
	duplicates: number;
	/** Blocks left out because they named a denied subject. */
	denied: number;
	/** Blocks with a secret replaced by `[secret]`. */
	redacted: number;
	/** Blocks dropped because redaction did not clear the scan. */
	refused: number;
	/** Files or lines that could not be read, by origin. Paths only, never content. */
	unreadable: string[];
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const fold = (text: string) =>
	text
		.normalize("NFKC")
		.toLowerCase()
		.replaceAll(/[^\p{L}\p{N}]+/gu, "");

const DATA_URI = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]*/gi;
// Long unbroken base64 or hex: images, archives and keys pasted into a tool result.
const ENCODED = /[A-Za-z0-9+/]{200,}={0,2}/g;

const clean = (text: string) =>
	text.replaceAll(DATA_URI, "[data]").replaceAll(ENCODED, "[encoded]").trim();

const cap = (text: string, max: number) =>
	text.length <= max
		? text
		: `${text.slice(0, max)} […${String(text.length - max)} characters cut]`;

/** The text parts of a tool result; images and other media are skipped. */
function resultText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}

	return Array.isArray(content)
		? content
				.flatMap((part: { type?: unknown; text?: unknown }) =>
					part.type === "text" && typeof part.text === "string" ? [part.text] : [],
				)
				.join("\n")
		: "";
}

/** What a tool call did, in a line a person would search for: the command, the message, the query. */
function callText(name: string, input: unknown): string {
	const record =
		typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
	const main = ["command", "text", "query", "prompt", "description", "file_path", "url"]
		.map((key) => record[key])
		.find((value): value is string => typeof value === "string");

	return `call ${name}: ${main ?? JSON.stringify(input)}`;
}

interface Line {
	readonly ts: string;
	readonly text: string;
}

/** The searchable lines of one transcript record, in order; empty for anything else. */
function recordLines(record: Record<string, unknown>, limits: TranscriptLimits): Line[] {
	const ts = record["timestamp"];
	const message = record["message"] as { content?: unknown } | undefined;

	if (
		typeof ts !== "string" ||
		(record["type"] !== "user" && record["type"] !== "assistant") ||
		record["isCompactSummary"] === true ||
		record["isMeta"] === true ||
		message === undefined
	) {
		return [];
	}

	const who = record["type"] === "user" ? "user" : "assistant";
	const content = message.content;

	if (typeof content === "string") {
		return [{ ts, text: `${who}: ${cap(clean(content), limits.userChars)}` }];
	}

	if (!Array.isArray(content)) {
		return [];
	}

	return content.flatMap((block: Record<string, unknown>): Line[] => {
		switch (block["type"]) {
			case "text": {
				const text = clean(typeof block["text"] === "string" ? block["text"] : "");

				return [{ ts, text: `${who}: ${who === "user" ? cap(text, limits.userChars) : text}` }];
			}
			case "tool_use": {
				return [
					{
						ts,
						text: cap(clean(callText(String(block["name"]), block["input"])), limits.callChars),
					},
				];
			}
			case "tool_result": {
				return [
					{ ts, text: `result: ${cap(clean(resultText(block["content"])), limits.resultChars)}` },
				];
			}
			default: {
				// Thinking, images and anything newer are not transcript text.
				return [];
			}
		}
	});
}

/** Splits text longer than `max` at whitespace, never inside a surrogate pair. */
function pieces(text: string, max: number): string[] {
	const result: string[] = [];
	let rest = text;

	while (rest.length > max) {
		let at = rest.slice(0, max).search(/\s\S*$/);

		if (at <= max / 2) {
			at = max;
		}

		if (/[\uD800-\uDBFF]/.test(rest.charAt(at - 1))) {
			at--;
		}

		result.push(rest.slice(0, at).trim());
		rest = rest.slice(at).trim();
	}

	return [...result, rest].filter(Boolean);
}

/** Every `.jsonl` file under the given folders. */
async function transcriptFiles(roots: readonly string[]): Promise<string[]> {
	const found: string[] = [];

	for (const root of roots) {
		// oxlint-disable-next-line no-await-in-loop -- a few folders; order does not matter, size does not either.
		const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);

		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				found.push(path.join(entry.parentPath, entry.name));
			}
		}
	}

	// Folder by folder, so `-home-agent/` sorts before `-home-agent--fork/`: a fork copies its
	// parent's messages, and the parent session should keep them.
	const segments = (file: string) => file.split(path.sep);

	return [...new Set(found)].toSorted((a, b) => {
		const [left, right] = [segments(a), segments(b)];

		for (let index = 0; index < Math.min(left.length, right.length); index++) {
			const order = (left[index] ?? "").localeCompare(right[index] ?? "", "en");

			if (order !== 0) {
				return order;
			}
		}

		return left.length - right.length;
	});
}

const home = os.homedir();
const originOf = (file: string) =>
	file.startsWith(`${home}/`) ? `~/${path.relative(home, file)}` : file;

/**
 * Reads every transcript under `roots` and writes the manifest to `out`, one source per line.
 * `denyKeywords` names out-of-scope subjects: a file whose path names one is skipped, and so is any
 * message whose working directory or text names one.
 */
export const collectTranscripts = (
	roots: readonly string[],
	out: string,
	denyKeywords: readonly string[],
	limits: TranscriptLimits = LIMITS,
) =>
	Effect.promise(async () => {
		const report: CollectTranscriptsReport = {
			files: 0,
			sources: 0,
			passages: 0,
			duplicates: 0,
			denied: 0,
			redacted: 0,
			refused: 0,
			unreadable: [],
		};
		const denied = denyKeywords.map(fold).filter(Boolean);
		const outOfScope = (text: string) => {
			const folded = fold(text);

			return denied.some((keyword) => folded.includes(keyword));
		};
		const seen = new Set<string>();
		const sink = createWriteStream(out);

		const emit = async (source: NewSource) => {
			if (!sink.write(`${JSON.stringify(source)}\n`)) {
				await once(sink, "drain");
			}

			report.sources++;
			report.passages += Object.keys(source.passages).length;
		};

		for (const file of await transcriptFiles(roots)) {
			const origin = originOf(file);

			if (outOfScope(origin)) {
				report.denied++;
				continue;
			}

			report.files++;

			const session = path.basename(file, ".jsonl");
			/** UTC day to the lines of that day. */
			const days = new Map<string, Line[]>();

			try {
				const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });

				// oxlint-disable-next-line no-await-in-loop -- one file at a time keeps memory flat and dedup in path order.
				for await (const raw of lines) {
					let record: Record<string, unknown>;

					try {
						record = JSON.parse(raw) as Record<string, unknown>;
					} catch {
						continue;
					}

					const uuid = record["uuid"];

					if (typeof uuid === "string") {
						if (seen.has(uuid)) {
							report.duplicates++;
							continue;
						}

						seen.add(uuid);
					}

					const cwd = typeof record["cwd"] === "string" ? record["cwd"] : "";

					for (const line of recordLines(record, limits)) {
						if (outOfScope(`${cwd}\n${line.text}`)) {
							report.denied++;
							continue;
						}

						let text = line.text;

						if (secretRules([text]).length > 0) {
							text = redactSecrets(text);

							if (secretRules([text]).length > 0) {
								report.refused++;
								continue;
							}

							report.redacted++;
						}

						const day = line.ts.slice(0, 10);
						const list = days.get(day) ?? [];

						list.push({ ts: line.ts, text });
						days.set(day, list);
					}
				}
			} catch {
				report.unreadable.push(origin);
				continue;
			}

			for (const [day, lines] of [...days].toSorted(([a], [b]) => a.localeCompare(b))) {
				const chunks: { ts: string; text: string }[] = [];
				let current: { ts: string; text: string } | undefined;

				for (const line of lines) {
					const time = line.ts.slice(11, 19);

					// Each piece is prefixed with its time, which the passage size counts too.
					for (const piece of pieces(line.text, limits.chunkChars - time.length - 1)) {
						const entry = `${time} ${piece}`;

						if (
							current !== undefined &&
							current.text.length + 1 + entry.length > limits.chunkChars
						) {
							chunks.push(current);
							current = undefined;
						}

						current =
							current === undefined
								? { ts: line.ts, text: entry }
								: { ts: current.ts, text: `${current.text}\n${entry}` };
					}
				}

				if (current !== undefined) {
					chunks.push(current);
				}

				for (let part = 0; part * limits.perSource < chunks.length; part++) {
					const group = chunks.slice(part * limits.perSource, (part + 1) * limits.perSource);
					const id = (index: number) => `t${String(index + 1)}`;
					const first = group[0]?.ts ?? `${day}T00:00:00Z`;

					// oxlint-disable-next-line no-await-in-loop -- the manifest is written in order, waiting on the stream.
					await emit({
						id: `doc-${sha256(`transcript\n${origin}\n${day}\n${String(part)}`).slice(0, 16)}`,
						kind: "transcript",
						title: `Transcript ${day} session ${session.slice(0, 8)}${part === 0 ? "" : ` part ${String(part + 1)}`}`,
						origin,
						sourceType: "PRIMARY",
						// Claude Code writes milliseconds; the schema wants a plain ISO time either way.
						captured: new Date(first).toISOString(),
						passages: Object.fromEntries(group.map((chunk, index) => [id(index), chunk.text])),
						headings: Object.fromEntries(
							group.map((chunk, index) => [id(index), `${session.slice(0, 8)} ${chunk.ts}`]),
						),
					});
				}
			}
		}

		sink.end();
		await once(sink, "finish");

		return report;
	});

/** Text a transaction carries before the next one starts, so no one commit holds everything. */
const BATCH_CHARS = 4_000_000;

export interface IngestTranscriptsReport {
	sources: number;
	passages: number;
	/** Already in the vault from an earlier run. */
	present: number;
	/** Refused by the write checks, by source ID and reason. Never content. */
	refused: { id: string; reason: string }[];
}

/** Writes manifest sources into `tier`, skipping any the vault already holds. */
export const ingestTranscripts = Effect.fnUntraced(function* (
	sources: readonly NewSource[],
	tier: Exclude<Tier, "shared"> = "personal",
) {
	const vault = yield* Vault;
	const view = yield* vault.view;
	const report: IngestTranscriptsReport = { sources: 0, passages: 0, present: 0, refused: [] };
	const batches: NewSource[][] = [];
	let size = Infinity;

	for (const source of sources) {
		if (view.locate(source.id) !== undefined) {
			report.present++;
			continue;
		}

		const chars = Object.values(source.passages).reduce((sum, text) => sum + text.length, 0);

		if (size + chars > BATCH_CHARS) {
			batches.push([]);
			size = 0;
		}

		batches.at(-1)?.push(source);
		size += chars;
	}

	for (const batch of batches) {
		yield* vault.transact(tier, `ingest ${String(batch.length)} transcript sources`, (tx) =>
			Effect.forEach(
				batch,
				(source) =>
					tx.putSource(source).pipe(
						Effect.andThen(
							Effect.sync(() => {
								report.sources++;
								report.passages += Object.keys(source.passages).length;
							}),
						),
						Effect.catchTags({
							SecretFound: (error) =>
								Effect.sync(() => {
									report.refused.push({
										id: source.id,
										reason: `secret scan: ${error.rules.join(", ")}`,
									});
								}),
							// The rejection may quote the record; the report names the source only.
							WriteRejected: () =>
								Effect.sync(() => {
									report.refused.push({ id: source.id, reason: "invalid record" });
								}),
						}),
					),
				{ concurrency: 1, discard: true },
			),
		);
	}

	return report;
});
