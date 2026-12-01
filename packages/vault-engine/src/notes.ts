import { Data } from "effect";

import type { Claim, Link, Run, Source, Tier, Topic } from "./schema.ts";

/**
 * How a record is written as an Obsidian note in the vault's repo, and read back. Every record is
 * one note named by its ID, `<tier>/<kind>/<id>.md`, with its title in `aliases` so Obsidian finds
 * it by name. Frontmatter values are written as JSON, which YAML reads too, so a value always comes
 * back exactly as written. A reference to another record is a wikilink, `[[id]]`. Parsing a note
 * gives back exactly the record it was rendered from; anything else in a note is refused.
 */

/** One tier's records, the way the engine holds them. */
interface Records {
	readonly claims: Record<string, Claim>;
	readonly sources: Record<string, Source>;
	readonly topics: Record<string, Topic>;
	readonly runs: Record<string, Run>;
}

export type Kind = keyof Records;

export const kinds = ["claims", "sources", "topics", "runs"] as const satisfies readonly Kind[];

/** The note a record lives in, relative to the repo. */
export const notePath = (tier: Tier, kind: Kind, id: string) => `${tier}/${kind}/${id}.md`;

/** Where a note path points: its tier, kind and record ID, or nothing for any other file. */
export function placeOf(relative: string): { tier: string; kind: Kind; id: string } | undefined {
	const match = /^([a-z]+)\/(claims|sources|topics|runs)\/([^/]+)\.md$/.exec(relative);

	return match ? { tier: match[1] ?? "", kind: match[2] as Kind, id: match[3] ?? "" } : undefined;
}

export class NoteError extends Data.TaggedError("NoteError")<{ readonly message: string }> {}

const link = (id: string) => `[[${id}]]`;

function unlink(value: unknown, where: string): string {
	const match = typeof value === "string" ? /^\[\[([^\]|#]+)\]\]$/.exec(value) : null;

	if (!match?.[1]) {
		throw new NoteError({ message: `${where}: expected a [[wikilink]]` });
	}

	return match[1];
}

const links = (ids: readonly string[]) => ids.map((id) => link(id));

function unlinks(value: unknown, where: string): string[] {
	if (!Array.isArray(value)) {
		throw new NoteError({ message: `${where}: expected a list of [[wikilinks]]` });
	}

	return value.map((each) => unlink(each, where));
}

/** Frontmatter in a fixed key order; undefined values are left out. */
function note(fields: Record<string, unknown>, body: string): string {
	const lines = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`);

	return `---\n${lines.join("\n")}\n---\n${body}`;
}

function split(text: string, where: string) {
	if (!text.startsWith("---\n")) {
		throw new NoteError({ message: `${where}: no frontmatter` });
	}

	const end = text.indexOf("\n---\n", 3);

	if (end === -1) {
		throw new NoteError({ message: `${where}: frontmatter is not closed` });
	}

	const fields = new Map<string, unknown>();

	for (const line of text.slice(4, end).split("\n")) {
		const at = line.indexOf(": ");

		if (at === -1) {
			throw new NoteError({ message: `${where}: frontmatter line is not "key: value"` });
		}

		try {
			fields.set(line.slice(0, at), JSON.parse(line.slice(at + 2)) as unknown);
		} catch {
			throw new NoteError({
				message: `${where}: frontmatter ${line.slice(0, at)} is not a JSON value`,
			});
		}
	}

	return { fields, body: text.slice(end + 5) };
}

/** Takes the named fields out of the frontmatter; any field left over is refused. */
function take(fields: Map<string, unknown>, where: string, ignore: readonly string[] = []) {
	const read = (key: string) => {
		const value = fields.get(key);

		fields.delete(key);

		return value;
	};

	return {
		read,
		done: () => {
			for (const key of ignore) {
				fields.delete(key);
			}

			const extra = [...fields.keys()];

			if (extra.length > 0) {
				throw new NoteError({ message: `${where}: unknown frontmatter ${extra.join(", ")}` });
			}
		},
	};
}

/** Only keys whose value is present, so an absent optional field stays absent. */
const defined = (record: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

const LINK_LINE =
	/^- (source|supports|contradicts|replaces):: \[\[([^\]#|]+)(?:#\^([^\]|]+))?\]\]$/;

function renderClaim(claim: Claim): string {
	const body = [
		claim.text,
		...(claim.links.length === 0 ? [] : ["", ...claim.links.map(linkLine)]),
	];

	return note(
		{
			topic: link(claim.topic),
			heading: claim.heading,
			source_type: claim.sourceType,
			status: claim.status,
			superseded_by: claim.supersededBy === undefined ? undefined : link(claim.supersededBy),
			reason: claim.reason,
			verdict: claim.verdict,
			stale: claim.stale,
			created: claim.created,
			updated: claim.updated,
			agent: claim.agent,
			owner: claim.owner,
			run: claim.run === undefined ? undefined : link(claim.run),
		},
		`${body.join("\n")}\n`,
	);
}

const linkLine = (each: Link) =>
	`- ${each.rel}:: [[${each.target}${each.passage === undefined ? "" : `#^${each.passage}`}]]`;

function parseClaim(id: string, text: string): Claim {
	const where = `claim ${id}`;
	const { fields, body } = split(text, where);
	const { read, done } = take(fields, where);
	const lines = body.split("\n");

	if (lines.at(-1) !== "") {
		throw new NoteError({ message: `${where}: the note does not end with a newline` });
	}

	lines.pop();

	const [claimText = "", gap, ...rest] = lines;

	if (gap !== undefined && (gap !== "" || rest.length === 0)) {
		throw new NoteError({ message: `${where}: expected the claim, a blank line, then its links` });
	}

	const parsedLinks = rest.map((line): Link => {
		const match = LINK_LINE.exec(line);

		if (!match) {
			throw new NoteError({ message: `${where}: not a link line` });
		}

		return {
			rel: match[1] as Link["rel"],
			target: match[2] ?? "",
			...(match[3] === undefined ? {} : { passage: match[3] }),
		};
	});
	const superseded = read("superseded_by");
	const run = read("run");
	const claim = defined({
		id,
		text: claimText,
		topic: unlink(read("topic"), `${where} topic`),
		heading: read("heading"),
		links: parsedLinks,
		sourceType: read("source_type"),
		status: read("status"),
		supersededBy: superseded === undefined ? undefined : unlink(superseded, where),
		reason: read("reason"),
		verdict: read("verdict"),
		stale: read("stale"),
		created: read("created"),
		updated: read("updated"),
		agent: read("agent"),
		owner: read("owner"),
		run: run === undefined ? undefined : unlink(run, where),
	});

	done();

	return claim as unknown as Claim;
}

/**
 * A passage opens with a comment that carries its ID, heading and length, so its text is taken by
 * length and can never be read as structure, and ends with its block ID for `[[src#^id]]` links.
 */
const passageOrder = (passages: Record<string, string>) =>
	Object.keys(passages).toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));

export function renderSource(source: Source): string {
	const parts = passageOrder(source.passages).map((id) => {
		const text = source.passages[id] ?? "";
		const heading = source.headings?.[id];
		const marker = JSON.stringify(defined({ id, heading, length: text.length }));

		return `%% passage ${marker} %%\n${text}\n\n^${id}\n`;
	});

	return note(
		{
			kind: source.kind,
			title: source.title,
			aliases: [source.title],
			url: source.url,
			origin: source.origin,
			owner: source.owner,
			note_path: source.notePath,
			source_type: source.sourceType,
			captured: source.captured,
			shelf_life_days: source.shelfLifeDays,
			status: source.status,
			replaced_by: source.replacedBy === undefined ? undefined : link(source.replacedBy),
			reason: source.reason,
			cites: source.cites,
			agent: source.agent,
		},
		parts.join("\n"),
	);
}

const MARKER = "%% passage ";

export function parseSource(id: string, text: string): Source {
	const where = `source ${id}`;
	const { fields, body } = split(text, where);
	const { read, done } = take(fields, where, ["aliases"]);
	const passages: Record<string, string> = {};
	const headings: Record<string, string> = {};
	let at = 0;

	while (at < body.length) {
		if (at > 0) {
			if (body[at] !== "\n") {
				throw new NoteError({ message: `${where}: passages are not separated by a blank line` });
			}

			at++;
		}

		const end = body.indexOf(" %%\n", at);

		if (!body.startsWith(MARKER, at) || end === -1) {
			throw new NoteError({ message: `${where}: expected a passage marker` });
		}

		const marker = JSON.parse(body.slice(at + MARKER.length, end)) as {
			id: string;
			heading?: string;
			length: number;
		};
		const start = end + 4;
		const passage = body.slice(start, start + marker.length);
		const tail = `\n\n^${marker.id}\n`;

		if (passage.length !== marker.length || !body.startsWith(tail, start + marker.length)) {
			throw new NoteError({ message: `${where}: passage ${marker.id} is not its stated length` });
		}

		passages[marker.id] = passage;

		if (marker.heading !== undefined) {
			headings[marker.id] = marker.heading;
		}

		at = start + marker.length + tail.length;
	}

	const replaced = read("replaced_by");
	const source = defined({
		id,
		kind: read("kind"),
		title: read("title"),
		url: read("url"),
		origin: read("origin"),
		owner: read("owner"),
		notePath: read("note_path"),
		sourceType: read("source_type"),
		captured: read("captured"),
		shelfLifeDays: read("shelf_life_days"),
		status: read("status"),
		replacedBy: replaced === undefined ? undefined : unlink(replaced, where),
		reason: read("reason"),
		passages,
		headings: Object.keys(headings).length === 0 ? undefined : headings,
		cites: read("cites"),
		agent: read("agent"),
	});

	done();

	return source as unknown as Source;
}

function renderTopic(topic: Topic): string {
	return note(
		{
			title: topic.title,
			owner: topic.owner,
			aliases: [topic.title],
			hub: topic.hub === undefined ? undefined : link(topic.hub),
			shelf_life_days: topic.shelfLifeDays,
			classification: topic.classification,
			headings: topic.headings,
		},
		`${topic.summary}\n`,
	);
}

/** A body that is one value followed by the newline the renderer added. */
function bodyValue(body: string, where: string) {
	if (!body.endsWith("\n")) {
		throw new NoteError({ message: `${where}: the note does not end with a newline` });
	}

	return body.slice(0, -1);
}

function parseTopic(id: string, text: string): Topic {
	const where = `topic ${id}`;
	const { fields, body } = split(text, where);
	const { read, done } = take(fields, where, ["aliases"]);
	const hub = read("hub");
	const topic = defined({
		id,
		title: read("title"),
		summary: bodyValue(body, where),
		owner: read("owner"),
		hub: hub === undefined ? undefined : unlink(hub, where),
		shelfLifeDays: read("shelf_life_days"),
		classification: read("classification"),
		headings: read("headings"),
	});

	done();

	return topic as unknown as Topic;
}

export function renderRun(run: Run): string {
	return note(
		{
			question: run.question,
			aliases: [run.question],
			date: run.date,
			agent: run.agent,
			owner: run.owner,
			topics: links(run.topics),
			answer: links(run.answer),
			created: links(run.created),
			updated: links(run.updated),
			reused: links(run.reused),
			stale: links(run.stale),
			gaps: run.gaps,
			rechecks: run.rechecks,
		},
		`${run.summary}\n`,
	);
}

function parseRun(id: string, text: string): Run {
	const where = `run ${id}`;
	const { fields, body } = split(text, where);
	const { read, done } = take(fields, where, ["aliases"]);
	const run = defined({
		id,
		question: read("question"),
		summary: bodyValue(body, where),
		date: read("date"),
		agent: read("agent"),
		owner: read("owner"),
		topics: unlinks(read("topics"), `${where} topics`),
		answer: unlinks(read("answer"), `${where} answer`),
		created: unlinks(read("created"), `${where} created`),
		updated: unlinks(read("updated"), `${where} updated`),
		reused: unlinks(read("reused"), `${where} reused`),
		stale: unlinks(read("stale"), `${where} stale`),
		gaps: read("gaps"),
		rechecks: read("rechecks"),
	});

	done();

	return run as unknown as Run;
}

export const render = {
	claims: renderClaim,
	sources: renderSource,
	topics: renderTopic,
	runs: renderRun,
} as const;

export const parse = {
	claims: parseClaim,
	sources: parseSource,
	topics: parseTopic,
	runs: parseRun,
} as const;
