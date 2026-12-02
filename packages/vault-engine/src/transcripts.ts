import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { Effect, Exit, FileSystem, Schema } from "effect";

import { Vault, strings } from "./engine.ts";
import type { NewSource } from "./engine.ts";
import { TierUnreadable } from "./errors.ts";
import { parseSource, renderSource } from "./notes.ts";
import type { OutboundScanner } from "./outbound-scan.ts";
import { indexTranscripts, transcriptIndexPath } from "./recall.ts";
import { Source, tiers } from "./schema.ts";
import type { Tier } from "./schema.ts";
import { secretRules } from "./secrets.ts";

/**
 * Agent session transcripts (Claude Code `.jsonl` files) as recallable episodes. `collect` runs on
 * the host that holds the transcripts and writes a manifest with one source per session and UTC
 * day, already filtered, so unfiltered text never leaves that host. A line the secret scan flags is
 * dropped whole, never cut around the match: what a pattern misses of a secret it half-matched
 * would survive. `ingest` writes the manifest into the transcript store on the vault host, outside
 * the repo, and indexes it; sources already in the vault are left alone, so a rerun adds nothing. A
 * passage the vault host's scan flags is redacted the same way, a whole entry at a time (see
 * `redactPassage`), and `redact` applies that to the store when the rules improve. Days still being
 * written are left for a later run, because a passage, once written, can never be completed.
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
	/** Lines left out because they, or the tool call a result answers, named a denied subject. */
	denied: number;
	/** Lines dropped because the secret scan flagged them, or the tool call a result answers. */
	refused: number;
	/** Passages dropped because the scan flagged them once their lines were joined. */
	passagesRefused: number;
	/** Session-days left for a later run because their UTC day has not ended. */
	open: number;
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
	/** The whole line; filters read this, and only `max` characters of it are kept. */
	readonly text: string;
	readonly max: number;
	/** The tool call a call line makes or a result line answers. */
	readonly call?: { readonly id: string; readonly result: boolean };
}

/** The searchable lines of one transcript record, in order; empty for anything else. */
function recordLines(record: Record<string, unknown>, limits: TranscriptLimits): Line[] {
	const ts = record["timestamp"];

	if (record["type"] === "response_item" && typeof ts === "string") {
		const item = record["payload"] as Record<string, unknown> | undefined;
		const role = item?.["role"];

		if (item?.["type"] === "message" && (role === "user" || role === "assistant")) {
			const parts = item["content"];

			if (!Array.isArray(parts)) {
				return [];
			}

			const text = parts
				.flatMap((part: { type?: string; text?: unknown } | null) =>
					(part?.type === "input_text" || part?.type === "output_text") &&
					typeof part.text === "string"
						? [part.text]
						: [],
				)
				.join("\n");

			return text &&
				!(
					role === "user" &&
					/^\s*(?:<environment_context>|<user_instructions>|# AGENTS\.md instructions for )/.test(
						text,
					)
				)
				? [
						{
							ts,
							text: `${role}: ${clean(text)}`,
							max: role === "user" ? limits.userChars : Infinity,
						},
					]
				: [];
		}

		const id = item?.["call_id"];

		if (typeof id !== "string" || !item) {
			return [];
		}

		const type = item["type"];

		if (type === "function_call" || type === "custom_tool_call") {
			const args = item[type === "function_call" ? "arguments" : "input"];

			if (typeof args !== "string" || typeof item["name"] !== "string") {
				return [];
			}

			return [
				{
					ts,
					text: clean(`call ${item["name"]}: ${args}`),
					max: limits.callChars,
					call: { id, result: false },
				},
			];
		}

		if (
			(type === "function_call_output" || type === "custom_tool_call_output") &&
			typeof item["output"] === "string"
		) {
			return [
				{
					ts,
					text: `result: ${clean(item["output"])}`,
					max: limits.resultChars,
					call: { id, result: true },
				},
			];
		}

		return [];
	}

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
	const said = who === "user" ? limits.userChars : Infinity;

	if (typeof content === "string") {
		return [{ ts, text: `${who}: ${clean(content)}`, max: said }];
	}

	if (!Array.isArray(content)) {
		return [];
	}

	return content.flatMap((block: Record<string, unknown>): Line[] => {
		const id = typeof block["id"] === "string" ? block["id"] : block["tool_use_id"];
		const call = (result: boolean) => (typeof id === "string" ? { call: { id, result } } : {});

		switch (block["type"]) {
			case "text": {
				const text = clean(typeof block["text"] === "string" ? block["text"] : "");

				return [{ ts, text: `${who}: ${text}`, max: said }];
			}
			case "tool_use": {
				return [
					{
						ts,
						text: clean(callText(String(block["name"]), block["input"])),
						max: limits.callChars,
						...call(false),
					},
				];
			}
			case "tool_result": {
				return [
					{
						ts,
						text: `result: ${clean(resultText(block["content"]))}`,
						max: limits.resultChars,
						...call(true),
					},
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

	// Oldest file first, so the session a message was first written in keeps it: forks and resumed
	// sessions copy their parent's history under the same message IDs. Path breaks ties.
	const files = [...new Set(found)];
	const born = new Map(
		await Promise.all(
			files.map(async (file) => {
				const info = await stat(file);

				// A copy keeps its original modification time and gets a new birth time: the earlier wins.
				return [file, Math.min(info.birthtimeMs || Infinity, info.mtimeMs)] as const;
			}),
		),
	);

	return files.toSorted(
		(a, b) => (born.get(a) ?? 0) - (born.get(b) ?? 0) || a.localeCompare(b, "en"),
	);
}

const home = os.homedir();
const originOf = (file: string) =>
	file.startsWith(`${home}/`) ? `~/${path.relative(home, file)}` : file;

export interface CollectOptions {
	readonly limits?: TranscriptLimits;
	/** The secret scan; the CLI passes the outbound scanner, which also knows the lab's secrets. */
	readonly scan?: OutboundScanner;
	/** Today's UTC date (`YYYY-MM-DD`); days from this one on are still open. */
	readonly today?: string;
}

/**
 * Reads every transcript under `roots` and writes the manifest to `out`, one source per line.
 * `denyKeywords` names out-of-scope subjects: a file whose path names one is skipped, and so is any
 * line whose working directory or text names one, and the result of a tool call that was left out.
 * Filters read a line whole, before it is cut to its cap.
 */
export const collectTranscripts = (
	roots: readonly string[],
	out: string,
	denyKeywords: readonly string[],
	options: CollectOptions = {},
) =>
	Effect.promise(async () => {
		const report: CollectTranscriptsReport = {
			files: 0,
			sources: 0,
			passages: 0,
			duplicates: 0,
			denied: 0,
			refused: 0,
			passagesRefused: 0,
			open: 0,
			unreadable: [],
		};
		const limits = options.limits ?? LIMITS;
		const scan = options.scan ?? secretRules;
		const today = options.today ?? new Date().toISOString().slice(0, 10);
		/** Tool calls left out, and why; their results go too, counted the same way. */
		const dropped = new Map<string, "denied" | "refused">();
		const denied = denyKeywords.map(fold).filter(Boolean);
		const outOfScope = (text: string) => {
			const folded = fold(text);

			return denied.some((keyword) => folded.includes(keyword));
		};

		const seen = new Set<string>();
		// Private-tier text: readable by its owner only, here and wherever it is copied.
		const sink = createWriteStream(out, { mode: 0o600 });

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

			const basename = path.basename(file, ".jsonl");
			const session =
				/^rollout-.*-([a-f0-9]{8})-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.exec(
					basename,
				)?.[1] ?? basename;
			/** UTC day to the lines of that day. */
			const days = new Map<string, Line[]>();
			let codexCwd = "";
			const codexCalls = new Set<string>();

			try {
				const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });

				// oxlint-disable-next-line no-await-in-loop -- one file at a time keeps memory flat and dedup in age order.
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

					if (record["type"] === "session_meta" || record["type"] === "turn_context") {
						const directory = (record["payload"] as { cwd?: unknown } | undefined)?.cwd;

						if (typeof directory === "string") {
							codexCwd = directory;
						}
					}

					const cwd = typeof record["cwd"] === "string" ? record["cwd"] : codexCwd;

					for (const line of recordLines(record, limits)) {
						if (record["type"] === "response_item" && line.call) {
							if (!line.call.result) {
								codexCalls.add(line.call.id);
							} else if (!codexCalls.has(line.call.id)) {
								// An unknown, malformed or absent call never cleared the deny and secret checks.
								report.refused++;

								continue;
							}
						}

						const leave = (counter: "denied" | "refused") => {
							report[counter]++;

							if (line.call?.result === false) {
								dropped.set(line.call.id, counter);
							}
						};

						const call = line.call?.result === true ? dropped.get(line.call.id) : undefined;

						// A denied Read's result names nothing denied itself; a refused `vault get`'s is the secret.
						if (call !== undefined) {
							report[call]++;

							continue;
						}

						if (outOfScope(`${cwd}\n${line.text}`)) {
							leave("denied");

							continue;
						}

						const text = cap(line.text, line.max);

						// Cutting a line can end a token where no pattern sees it, so both forms are scanned.
						if (scan([line.text, text]).length > 0) {
							leave("refused");

							continue;
						}

						const day = line.ts.slice(0, 10);
						const list = days.get(day) ?? [];

						list.push({ ts: line.ts, text, max: line.max });
						days.set(day, list);
					}
				}
			} catch {
				report.unreadable.push(origin);

				continue;
			}

			for (const [day, lines] of [...days].toSorted(([a], [b]) => a.localeCompare(b))) {
				if (day >= today) {
					report.open++;

					continue;
				}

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

				// What is written is scanned as written: joined lines can match where no line does.
				const safe = chunks.filter((chunk) => {
					const passes = scan([chunk.text]).length === 0;

					if (!passes) {
						report.passagesRefused++;
					}

					return passes;
				});

				chunks.length = 0;
				chunks.push(...safe);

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

/** What a redaction replaced: passages and entries, and how often each rule fired. Never content. */
export interface Redactions {
	sources: number;
	passages: number;
	entries: number;
	rules: Record<string, number>;
}

const noRedactions = (): Redactions => ({ sources: 0, passages: 0, entries: 0, rules: {} });

function addRedactions(into: Redactions, from: Redactions) {
	into.sources += from.sources;
	into.passages += from.passages;
	into.entries += from.entries;

	for (const [rule, count] of Object.entries(from.rules)) {
		into.rules[rule] = (into.rules[rule] ?? 0) + count;
	}
}

const ENTRY = /^(\d{2}:\d{2}:\d{2} )/;

/**
 * Replaces every entry of a passage the scan flags with `[REDACTED:<rules>]`, keeping its time. An
 * entry is a line that starts with a time and the lines that continue it, so the whole message or
 * tool line goes, never only the matched span. A passage still flagged once its entries are joined
 * is replaced whole. Returns the text and the rules that fired, or nothing when it was clean.
 */
function redactPassage(
	text: string,
	scan: OutboundScanner = secretRules,
): { text: string; entries: number; rules: string[] } | undefined {
	if (scan([text]).length === 0) {
		return undefined;
	}

	const entries: string[][] = [];

	for (const line of text.split("\n")) {
		const last = entries.at(-1);

		if (last === undefined || ENTRY.test(line)) {
			entries.push([line]);
		} else {
			last.push(line);
		}
	}

	const fired = new Set<string>();
	let count = 0;
	const redacted = entries
		.map((lines) => {
			const entry = lines.join("\n");
			const rules = scan([entry]);

			if (rules.length === 0) {
				return entry;
			}

			count++;
			rules.forEach((rule) => fired.add(rule));

			return `${ENTRY.exec(entry)?.[1] ?? ""}[REDACTED:${rules.join(",")}]`;
		})
		.join("\n");
	const left = scan([redacted]);

	if (left.length > 0) {
		left.forEach((rule) => fired.add(rule));

		return { text: `[REDACTED:${left.join(",")}]`, entries: entries.length, rules: [...fired] };
	}

	return { text: redacted, entries: count, rules: [...fired] };
}

/** A source with every flagged passage redacted, counted into `into`; the same source when clean. */
function redactSource<A extends { readonly passages: Readonly<Record<string, string>> }>(
	source: A,
	into: Redactions,
): A {
	const before = into.passages;
	const passages = Object.fromEntries(
		Object.entries(source.passages).map(([id, text]) => {
			const result = redactPassage(text);

			if (result === undefined) {
				return [id, text];
			}

			into.passages++;
			into.entries += result.entries;

			for (const rule of result.rules) {
				into.rules[rule] = (into.rules[rule] ?? 0) + 1;
			}

			return [id, result.text];
		}),
	);

	if (into.passages === before) {
		return source;
	}

	into.sources++;

	return { ...source, passages };
}

export interface IngestTranscriptsReport {
	sources: number;
	passages: number;
	/** Already in the vault from an earlier run. */
	present: number;
	/** Present sources whose manifest passages differ from the vault's: never rewritten, only named. */
	changed: string[];
	/** Refused by the write checks, by source ID and reason. Never content. */
	refused: { id: string; reason: string }[];
	/** Passages redacted before they were written. */
	redacted: Redactions;
}

/** Where transcript notes live: outside the repo, one folder per tier, never committed. */
const transcriptDir = (root: string, tier: Tier) => path.join(root, "transcripts", tier);

const transcriptFile = (root: string, tier: Tier, id: string) =>
	path.join(transcriptDir(root, tier), `${id}.md`);

/**
 * Writes one transcript note whole: to a temporary file, then renamed into place.
 *
 * @internal Exported for its tests.
 */
export const writeTranscript = Effect.fnUntraced(function* (
	root: string,
	tier: Tier,
	source: Source,
) {
	const fs = yield* FileSystem.FileSystem;
	const target = transcriptFile(root, tier, source.id);
	const temporary = `${target}.${String(process.pid)}.tmp`;

	yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
	yield* fs.writeFileString(temporary, renderSource(source), { mode: 0o600 });
	yield* fs.rename(temporary, target);
});

const readNote = Effect.fnUntraced(function* (id: string, file: string) {
	const tier = path.basename(path.dirname(file)) as Tier;
	const text = yield* (yield* FileSystem.FileSystem).readFileString(file);
	const source = yield* Effect.try({
		try: () => parseSource(id, text),
		catch: (cause) => new TierUnreadable({ tier, reason: `transcript ${id}: ${String(cause)}` }),
	});

	return { tier, source };
});

/** The source IDs the transcript index holds. */
const indexedTranscripts = Effect.gen(function* () {
	const file = transcriptIndexPath((yield* Vault).root);

	if (!existsSync(file)) {
		return new Set<string>();
	}

	const db = new DatabaseSync(file, { readOnly: true });

	try {
		return new Set(
			db
				.prepare("SELECT DISTINCT source FROM passage")
				.all()
				.map((row) => String(row["source"])),
		);
	} finally {
		db.close();
	}
});

/** Every transcript source in the store, with its tier. */
const readTranscripts = Effect.gen(function* () {
	const vault = yield* Vault;
	const fs = yield* FileSystem.FileSystem;
	const found: { tier: Tier; source: Source }[] = [];

	for (const tier of tiers) {
		const dir = transcriptDir(vault.root, tier);
		const names = (yield* fs.exists(dir)) ? yield* fs.readDirectory(dir) : [];

		for (const name of names.filter((each) => each.endsWith(".md")).toSorted()) {
			found.push(yield* readNote(name.slice(0, -3), path.join(dir, name)));
		}
	}

	return found;
});

/**
 * Rescans the transcript store with the current rules, rewrites every note with a passage they
 * flag, redacted, and rebuilds the transcript index, all under the lock an ingest takes.
 */
export const redactTranscripts = Effect.scoped(
	Effect.gen(function* () {
		const vault = yield* Vault;

		yield* vault.lock;

		const report = { notes: 0, ...noRedactions() };
		const all: { tier: Tier; source: Source }[] = [];

		const rewrite: { tier: Tier; source: Source }[] = [];

		for (const { tier, source } of yield* readTranscripts) {
			const redacted = redactSource(source, report);

			report.notes++;
			all.push({ tier, source: redacted });

			if (redacted !== source) {
				rewrite.push({ tier, source: redacted });
			}
		}

		// Should a rewrite fail part way, the index is rebuilt from what the store then holds, so it
		// never keeps text a rewritten note no longer has.
		yield* Effect.forEach(
			rewrite,
			({ tier, source }) => writeTranscript(vault.root, tier, source),
			{ concurrency: 1 },
		).pipe(
			Effect.onError(() =>
				readTranscripts.pipe(
					Effect.flatMap((stored) => indexTranscripts(stored, true)),
					Effect.ignore,
				),
			),
		);

		yield* indexTranscripts(all, true);

		return report;
	}),
);

/** Rebuilds the transcript index from the transcript store, under the lock an ingest takes. */
export const reindexTranscripts = Effect.scoped(
	Effect.gen(function* () {
		yield* (yield* Vault).lock;

		const all = yield* readTranscripts;

		return { sources: all.length, passages: yield* indexTranscripts(all, true) };
	}),
);

/**
 * Writes manifest sources into the transcript store under `tier`, skipping any the vault already
 * holds, then adds them to the transcript index. Transcripts are never committed to the repo: they
 * are large, written once and read through the index. Each is checked against the source schema and
 * secret-scanned whole before its note is written.
 */
export const ingestTranscripts = Effect.fnUntraced(function* (
	sources: readonly NewSource[],
	tier: Exclude<Tier, "shared"> = "personal",
) {
	const vault = yield* Vault;
	const report: IngestTranscriptsReport = {
		sources: 0,
		passages: 0,
		present: 0,
		changed: [],
		refused: [],
		redacted: noRedactions(),
	};
	const added: { tier: Tier; source: Source }[] = [];

	yield* Effect.scoped(
		Effect.gen(function* () {
			yield* vault.lock;

			const view = yield* vault.view;
			const indexed = yield* indexedTranscripts;

			for (const manifest of sources) {
				// Counted only once the source is written: a present or refused one redacts nothing.
				const pending = noRedactions();
				const input = redactSource(manifest, pending);
				const file = tiers
					.map((each) => transcriptFile(vault.root, each, input.id))
					.find((each) => existsSync(each));
				const stored = file === undefined ? undefined : yield* readNote(input.id, file);

				// A note an earlier ingest wrote but did not get to index is indexed now.
				if (stored !== undefined && !indexed.has(input.id)) {
					added.push({ tier: stored.tier, source: stored.source });
				}

				const present = view.source(input.id) ?? stored?.source;

				if (present !== undefined) {
					report.present++;

					if (!isDeepStrictEqual(present.passages, input.passages)) {
						report.changed.push(input.id);
					}

					continue;
				}

				const rules = secretRules(strings(input));

				if (rules.length > 0) {
					report.refused.push({ id: input.id, reason: `secret scan: ${rules.join(", ")}` });

					continue;
				}

				const decoded = Schema.decodeExit(Source)(
					{ ...input, kind: "transcript", agent: vault.agent, status: "active" },
					{ onExcessProperty: "error" },
				);

				// The rejection may quote the record; the report names the source only.
				if (Exit.isFailure(decoded)) {
					report.refused.push({ id: input.id, reason: "invalid record" });

					continue;
				}

				const source = decoded.value;

				yield* writeTranscript(vault.root, tier, source);
				added.push({ tier, source });
				addRedactions(report.redacted, pending);
				report.sources++;
				report.passages += Object.keys(source.passages).length;
			}

			if (added.length > 0) {
				yield* indexTranscripts(added);
			}
		}),
	);

	return report;
});
