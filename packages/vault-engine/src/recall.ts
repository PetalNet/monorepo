import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Clock, Effect, FileSystem, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { Vault } from "./engine.ts";
import { TierUnreadable } from "./errors.ts";
import { memorySources, readMemory } from "./memory.ts";
import { VaultPrincipal, readableTiers } from "./principal.ts";
import {
	Claim,
	FreshnessBasis,
	Relation,
	Source,
	Tier,
	freshnessBasis,
	freshnessWithBasis,
	tiers,
} from "./schema.ts";
import { secretRules } from "./secrets.ts";

/**
 * The claim index is a read replica: a SQLite file rebuilt from the vault's notes and swapped in
 * with one rename, so a reader (the per-prompt recall hook) never sees a half-built index and never
 * needs the repo or the NAS. Transcripts have an index of their own (`transcripts.sqlite`), built
 * from the transcript store, so rebuilding the claim index after a write never reindexes them.
 */
const PASSAGES = `
CREATE TABLE passage(
	source TEXT NOT NULL, passage TEXT NOT NULL, tier TEXT NOT NULL, kind TEXT NOT NULL,
	title TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, freshness TEXT NOT NULL, basis TEXT NOT NULL,
	PRIMARY KEY(source, passage));
CREATE VIRTUAL TABLE passage_fts USING fts5(source UNINDEXED, passage UNINDEXED, text, context, tokenize='porter unicode61');
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
const SCHEMA = `
CREATE TABLE claim(
	id TEXT PRIMARY KEY, tier TEXT NOT NULL, topic TEXT NOT NULL,
	title TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
	source_type TEXT NOT NULL, verdict TEXT, freshness TEXT NOT NULL, sources TEXT NOT NULL,
	created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE VIRTUAL TABLE claim_fts USING fts5(id UNINDEXED, text, context, tokenize='porter unicode61');
${PASSAGES}`;

const SourceFreshness = Schema.Literals(["fresh", "stale", "replaced", "retracted"]);

const SourceRef = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	rel: Relation,
	passage: Schema.optionalKey(Schema.String),
	url: Schema.optionalKey(Schema.String),
	captured: Schema.String,
	freshness: SourceFreshness,
	basis: FreshnessBasis,
});

export type SourceRef = typeof SourceRef.Type;

export const ClaimCard = Schema.Struct({
	id: Schema.String,
	tier: Tier,
	title: Schema.String,
	heading: Schema.String,
	text: Schema.String,
	status: Claim.fields.status,
	sourceType: Claim.fields.sourceType,
	verdict: Schema.NullOr(Schema.String),
	/** What the claim's evidence looks like today: `flagged` means a cited source was retired. */
	freshness: Schema.Literals(["fresh", "stale", "flagged", "unsourced"]),
	sources: Schema.Array(SourceRef),
	score: Schema.Finite,
});
export type ClaimCard = typeof ClaimCard.Type;

export const PassageHit = Schema.Struct({
	source: Schema.String,
	passage: Schema.String,
	tier: Tier,
	kind: Source.fields.kind,
	title: Schema.String,
	heading: Schema.String,
	text: Schema.String,
	freshness: SourceFreshness,
	basis: FreshnessBasis,
	score: Schema.Finite,
});
export type PassageHit = typeof PassageHit.Type;

const { sourceType, score: _claimScore, ...claimFields } = ClaimCard.fields;
const ClaimRow = Schema.Struct({
	...claimFields,
	source_type: sourceType,
	sources: Schema.fromJsonString(Schema.Array(SourceRef)),
	rank: Schema.Finite,
});
const { score: _passageScore, basis: passageBasis, ...passageFields } = PassageHit.fields;
const PassageRow = Schema.Struct({
	...passageFields,
	basis: Schema.fromJsonString(passageBasis),
	rank: Schema.Finite,
});

export const indexPath = (root: string) => path.join(root, "index.sqlite");
export const transcriptIndexPath = (root: string) => path.join(root, "transcripts.sqlite");
export const memoryIndexPath = (root: string) => path.join(root, "memory.sqlite");

/** Which index: the claim index, the transcripts' or janet-memory's. */
export type IndexName = "claims" | "transcripts" | "memory";

const pathOf = (root: string, name: IndexName) =>
	({ claims: indexPath, transcripts: transcriptIndexPath, memory: memoryIndexPath })[name](root);

/** When an index was last built, or nothing when there is none yet. */
export const indexBuilt = Effect.fnUntraced(function* (name: IndexName = "claims") {
	const vault = yield* Vault;
	const fs = yield* FileSystem.FileSystem;
	const file = pathOf(vault.root, name);

	if (!(yield* fs.exists(file))) {
		return undefined;
	}

	return yield* Effect.acquireUseRelease(
		Effect.sync(() => new DatabaseSync(file, { readOnly: true })),
		(db) =>
			Effect.sync(() => {
				const row = db.prepare("SELECT value FROM meta WHERE key = 'built'").get();

				return typeof row?.["value"] === "string" ? row["value"] : undefined;
			}),
		(db) =>
			Effect.sync(() => {
				db.close();
			}),
	);
});

type Inserts = ReturnType<typeof passageInserts>;

const passageInserts = (db: DatabaseSync) => ({
	passage: db.prepare("INSERT INTO passage VALUES(?,?,?,?,?,?,?,?,?)"),
	passageFts: db.prepare("INSERT INTO passage_fts VALUES(?,?,?,?)"),
});

/** Indexes a source's passages; returns how many. */
function indexSource(inserts: Inserts, tier: Tier, source: Source, now: Date) {
	const basis = freshnessBasis(source, undefined, []);
	const fresh = freshnessWithBasis(source, basis, now);
	let count = 0;

	for (const [id, text] of Object.entries(source.passages)) {
		const heading = source.headings?.[id] ?? "";

		inserts.passage.run(
			source.id,
			id,
			tier,
			source.kind,
			source.title,
			heading,
			text,
			fresh,
			JSON.stringify(basis),
		);

		inserts.passageFts.run(source.id, id, text, `${source.title} ${heading}`);
		count++;
	}

	return count;
}

/**
 * Builds an index in a temporary file beside the target and swaps it in with one rename, so a
 * reader never sees half of one. `from` copies an existing index to add to; without it the index
 * starts empty.
 */
const swapIndex = Effect.fnUntraced(function* <A>(
	target: string,
	schema: string,
	build: (db: DatabaseSync, now: Date) => A,
	from?: string,
) {
	const fs = yield* FileSystem.FileSystem;
	const now = new Date(yield* Clock.currentTimeMillis);
	const temporary = `${target}.${String(process.pid)}.tmp`;

	yield* fs.remove(temporary, { force: true });

	if (from !== undefined && (yield* fs.exists(from))) {
		yield* fs.copyFile(from, temporary);
	}

	const fresh = !(yield* fs.exists(temporary));
	const result = yield* Effect.acquireUseRelease(
		Effect.sync(() => new DatabaseSync(temporary)),
		(db) =>
			Effect.sync(() => {
				if (fresh) {
					db.exec(schema);
				}

				db.exec("BEGIN");

				const built = build(db, now);

				db.prepare("INSERT OR REPLACE INTO meta VALUES('built', ?)").run(now.toISOString());
				db.exec("COMMIT");

				return built;
			}),
		(db) =>
			Effect.sync(() => {
				db.close();
			}),
	).pipe(Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)));

	yield* fs.rename(temporary, target);

	return result;
});

/** Rebuilds a passage index from these sources, with `meta` beside its build time. */
const indexPassages = Effect.fnUntraced(function* (
	target: string,
	sources: readonly { readonly tier: Tier; readonly source: Source }[],
	meta: Readonly<Record<string, string>> = {},
) {
	return yield* swapIndex(target, PASSAGES, (db, now) => {
		const inserts = passageInserts(db);
		const setMeta = db.prepare("INSERT OR REPLACE INTO meta VALUES(?, ?)");

		for (const [key, value] of Object.entries(meta)) {
			setMeta.run(key, value);
		}

		return sources.reduce(
			(sum, { tier, source }) => sum + indexSource(inserts, tier, source, now),
			0,
		);
	});
});

/** Adds transcript sources to the transcript index. */
export const indexTranscripts = Effect.fnUntraced(function* (
	sources: readonly { readonly tier: Tier; readonly source: Source }[],
	rebuild = false,
) {
	const target = transcriptIndexPath((yield* Vault).root);

	return yield* swapIndex(
		target,
		PASSAGES,
		(db, now) => {
			const inserts = passageInserts(db);

			return sources.reduce(
				(sum, { tier, source }) => sum + indexSource(inserts, tier, source, now),
				0,
			);
		},
		rebuild ? undefined : target,
	);
});

/** Rebuilds the claim index from the documents and swaps it in with one rename. */
export const reindex = Effect.gen(function* () {
	const vault = yield* Vault;
	const view = yield* vault.view;
	// A broken checkout must not stop the claim index: its notes then read as gone from master.
	const checkout = yield* Effect.try({
		try: () => readMemory(vault.root),
		catch: (cause) => new TierUnreadable({ tier: "memory", reason: String(cause) }),
	}).pipe(
		Effect.catch((error) =>
			Effect.as(Effect.logWarning(`Memory checkout unreadable: ${error.reason}`), undefined),
		),
	);
	const memory = new Map(
		(checkout === undefined ? [] : memorySources(checkout, vault.agent)).map((source) => [
			source.id,
			source,
		]),
	);
	/** A claim's source: a record, or a memory note; one gone from master counts as retracted. */
	const sourceOf = (id: string, now: Date): Source | undefined =>
		id.startsWith("memory/")
			? (memory.get(id) ?? {
					id,
					kind: "memory",
					title: `${id} (no longer in janet-memory)`,
					sourceType: "PRIMARY",
					captured: now.toISOString(),
					status: "retracted",
					passages: {},
					agent: vault.agent,
				})
			: view.source(id);

	return yield* swapIndex(indexPath(vault.root), SCHEMA, (db, now) => {
		const counted = { claims: 0, passages: 0 };
		const claim = db.prepare("INSERT INTO claim VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
		const claimFts = db.prepare("INSERT INTO claim_fts VALUES(?,?,?)");
		const inserts = passageInserts(db);

		for (const tier of tiers) {
			const state = view.tiers[tier];
			const checks = Object.values(state.runs).flatMap((run) => run.rechecks ?? []);

			for (const record of Object.values(state.claims)) {
				const topic = state.topics[record.topic];
				const title = topic?.title ?? record.topic;
				const sources = record.links.flatMap((link) => {
					const source = sourceOf(link.target, now);

					const basis = source ? freshnessBasis(source, topic, checks) : undefined;
					const sourceTier = (id: string) =>
						id.startsWith("memory/") ? "agent" : view.locate(id)?.tier;
					const dependencies = [
						link.target,
						...checks.filter((check) => check.topic === record.topic).map((check) => check.source),
					].map(sourceTier);

					return source && basis
						? [
								{
									id: source.id,
									...(dependencies.every((each) => each !== undefined)
										? { readTiers: [...new Set(dependencies)] }
										: {}),
									title: source.title,
									rel: link.rel,
									...(link.passage === undefined ? {} : { passage: link.passage }),
									...(source.url === undefined ? {} : { url: source.url }),
									captured: source.captured,
									freshness: freshnessWithBasis(source, basis, now),
									basis,
								},
							]
						: [];
				});
				const backing = sources.filter(
					(source) => source.rel === "source" || source.rel === "supports",
				);
				// Retirement never edits another owner's claim; its indexed flag still follows the source.
				const retired = sources.some(
					(source) =>
						!source.id.startsWith("memory/") &&
						(source.freshness === "retracted" || source.freshness === "replaced"),
				);
				const evidence: ClaimCard["freshness"] =
					record.stale || retired
						? "flagged"
						: backing.length === 0
							? "unsourced"
							: backing.every((source) => source.freshness !== "fresh")
								? "stale"
								: "fresh";

				claim.run(
					record.id,
					tier,
					record.topic,
					title,
					record.heading,
					record.text,
					record.status,
					record.sourceType,
					record.verdict ?? null,
					evidence,
					JSON.stringify(sources),
					record.created,
					record.updated,
				);

				// The note title and heading are the claim's retrieval context, at no inference cost.
				claimFts.run(record.id, record.text, `${title} ${record.heading}`);
				counted.claims++;
			}

			for (const source of Object.values(state.sources)) {
				counted.passages += indexSource(inserts, tier, source, now);
			}
		}

		return counted;
	});
});

/** Turns free text into an FTS5 query: each word quoted, any may match, ranking sorts it out. */
export function ftsQuery(text: string): string {
	const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu))];

	return words.map((word) => `"${word}"`).join(" OR ");
}

export interface RecallOptions {
	readonly k?: number;
	readonly tiers?: readonly Tier[];
	/** Superseded and retracted claims are left out unless asked for. */
	readonly includeInactive?: boolean;
}

/**
 * Runs one query against each named index that exists; no index yet, or a query with no words,
 * finds nothing. Rows from several indexes are merged by rank.
 */
const search = <A extends { readonly rank: number }>(
	query: string,
	sql: (scoped: boolean) => string,
	row: Schema.Decoder<A>,
	options: RecallOptions,
	names: readonly IndexName[] = ["claims"],
): Recall<A> =>
	Effect.gen(function* () {
		const vault = yield* Vault;
		const fs = yield* FileSystem.FileSystem;
		const match = ftsQuery(query);
		const k = options.k ?? 8;
		const found: A[] = [];
		const principal = yield* VaultPrincipal;
		const restricted =
			principal !== undefined && tiers.some((tier) => !principal.tiers.includes(tier));
		const allowed = (yield* readableTiers).filter(
			(tier) => options.tiers?.includes(tier) !== false,
		);

		if (match === "" || allowed.length === 0) {
			return [];
		}

		for (const name of names) {
			if (name === "memory" && !allowed.includes("agent")) {
				continue;
			}

			if (name === "transcripts" && allowed.every((tier) => tier === "shared")) {
				continue;
			}

			const file = pathOf(vault.root, name);

			if (!(yield* fs.exists(file))) {
				continue;
			}

			const rows = yield* Effect.acquireUseRelease(
				Effect.sync(() => new DatabaseSync(file, { readOnly: true })),
				(db) =>
					Effect.sync(() =>
						db
							.prepare(sql(restricted))
							.all(match, JSON.stringify({ rows: allowed, grants: principal?.tiers }), k),
					),
				(db) =>
					Effect.sync(() => {
						db.close();
					}),
			);

			found.push(...(yield* Schema.decodeEffect(Schema.Array(row))(rows).pipe(Effect.orDie)));
		}

		return found.toSorted((a, b) => a.rank - b.rank).slice(0, k);
	});

type Recall<A> = Effect.Effect<readonly A[], PlatformError, Vault | FileSystem.FileSystem>;

/**
 * BM25 exposes term frequencies across the whole index. Scoped results rank only this row's
 * matches.
 */
const rankSql = (table: "claim_fts" | "passage_fts", scoped: boolean) => {
	const text = table === "claim_fts" ? 1 : 2;

	if (!scoped) {
		return `bm25(${table}, ${text === 1 ? "0.0" : "0.0, 0.0"}, 1.0, 0.5)`;
	}

	const hits = (col: number, field: string) =>
		`(length(highlight(${table}, ${String(col)}, '+', '')) - length(${table}.${field}))`;

	return `-(2 * ${hits(text, "text")} + ${hits(text + 1, "context")})`;
};

export const recallClaims = (query: string, options: RecallOptions = {}): Recall<ClaimCard> =>
	search(
		query,
		(scoped) => `SELECT claim.*, ${rankSql("claim_fts", scoped)} AS rank FROM claim_fts
			 JOIN claim ON claim.id = claim_fts.id
			 WHERE claim_fts MATCH ? ${options.includeInactive === true ? "" : "AND claim.status = 'active'"}
			 AND claim.tier IN (SELECT value FROM json_each(?2, '$.rows'))
			 ${
					scoped
						? `AND NOT EXISTS (
				SELECT 1 FROM json_each(claim.sources) AS source
				WHERE coalesce(json_array_length(source.value, '$.readTiers'), 0) = 0
				OR EXISTS (SELECT value FROM json_each(source.value, '$.readTiers')
				           EXCEPT SELECT value FROM json_each(?2, '$.grants'))
			 )`
						: ""
				}
			 ORDER BY rank, claim.id LIMIT ?3`,
		ClaimRow,
		options,
	).pipe(
		Effect.map((rows) =>
			rows.map(({ source_type, rank, ...card }): ClaimCard => ({
				...card,
				sourceType: source_type,
				score: -rank,
			})),
		),
	);

export const recallPassages = (query: string, options: RecallOptions = {}): Recall<PassageHit> =>
	search(
		query,
		(scoped) => `SELECT passage.*, ${rankSql("passage_fts", scoped)} AS rank FROM passage_fts
			 JOIN passage ON passage.source = passage_fts.source AND passage.passage = passage_fts.passage
			 WHERE passage_fts MATCH ? AND passage.tier IN (SELECT value FROM json_each(?, '$.rows'))
			 ORDER BY rank, passage.source, passage.passage LIMIT ?`,
		PassageRow,
		options,
		["claims", "transcripts", "memory"],
	).pipe(
		Effect.map((rows) => rows.map(({ rank, ...hit }): PassageHit => ({ ...hit, score: -rank }))),
	);

/**
 * One line an agent can read and cite: the claim, where it lives, its evidence and how fresh that
 * is.
 */
export function renderCard(card: ClaimCard): string {
	const sources = card.sources
		.map(
			(source) =>
				`${source.rel} ${source.title} (${source.id}, ${source.captured.slice(0, 10)}, ${source.freshness})`,
		)
		.join("; ");

	return `[${card.id}] ${card.title} > ${card.heading}: ${card.text} | ${card.sourceType}, ${card.freshness}${sources === "" ? "" : ` | ${sources}`}`;
}

export const renderPassage = (hit: PassageHit) =>
	`[${hit.source}#^${hit.passage}] ${hit.title}${hit.heading === "" ? "" : ` > ${hit.heading}`} (${hit.kind}, ${hit.freshness}): ${hit.text.slice(0, 400)}`;

/**
 * Records what a recall returned. Paired with the op log (which claims an agent then cited), this
 * is the training signal for a later reranker; nothing reads it yet.
 */
export const logRecall = Effect.fnUntraced(function* (query: string, ids: readonly string[]) {
	const vault = yield* Vault;
	const principal = yield* VaultPrincipal;
	const fs = yield* FileSystem.FileSystem;
	const ts = new Date(yield* Clock.currentTimeMillis).toISOString();
	// A query is whatever an agent was asked; one that carries a credential is logged without its text.
	const logged = secretRules([query]).length > 0 ? null : query;
	const dir = path.join(vault.root, "log");

	yield* fs.makeDirectory(dir, { recursive: true });

	yield* fs.writeFileString(
		path.join(dir, "recall.jsonl"),
		`${JSON.stringify({ ts, agent: principal?.agent ?? vault.agent, query: logged, ids })}\n`,
		{ flag: "a" },
	);
});

export interface MemoryIndexReport {
	commit: string | null;
	notes: number;
	passages: number;
	/** Sections left out because the secret scan flagged them, as `<note> > <heading>`. */
	refused: string[];
}

/**
 * Rebuilds the memory index from the janet-memory checkout in the notes tree (emptied when there is
 * none), then the claim index, whose claims may cite memory notes.
 */
export const reindexMemory = Effect.gen(function* () {
	const vault = yield* Vault;
	const checkout = yield* Effect.orDie(
		Effect.try({
			try: () => readMemory(vault.root),
			catch: (cause) => new TierUnreadable({ tier: "memory", reason: String(cause) }),
		}),
	);

	const report: MemoryIndexReport = {
		commit: checkout?.commit ?? null,
		notes: checkout?.notes.size ?? 0,
		passages: 0,
		refused: [],
	};
	const sources =
		checkout === undefined ? [] : memorySources(checkout, vault.agent, report.refused);

	report.passages = yield* indexPassages(
		memoryIndexPath(vault.root),
		sources.map((source) => ({ tier: "agent" as const, source })),
		{ commit: checkout?.commit ?? "" },
	);

	yield* reindex;

	return report;
});
