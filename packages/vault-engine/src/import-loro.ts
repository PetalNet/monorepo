import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { Effect, FileSystem } from "effect";
import { LoroDoc } from "loro-crdt";

import { Vault, strings } from "./engine.ts";
import type { TierState } from "./engine.ts";
import { WriteRejected } from "./errors.ts";
import { kinds, notePath, render } from "./notes.ts";
import type { Kind } from "./notes.ts";
import { ftsQuery, indexPath, transcriptIndexPath } from "./recall.ts";
import { tiers } from "./schema.ts";
import type { Claim, Source, Tier } from "./schema.ts";
import { secretRules } from "./secrets.ts";
import { Repo } from "./store.ts";
import { readTranscripts, writeTranscript } from "./transcripts.ts";

/**
 * One-time import of the Loro tier documents (`<docs>/<tier>.loro`) into the vault repo. The Loro
 * files are only read. Every Loro change becomes one commit with the same author, time and message,
 * so `vault history` still shows who wrote what; transcript sources go to the transcript store
 * instead of the repo. Remove this module, and `loro-crdt`, once the import is verified and the old
 * files are retired.
 */

/** The Loro layout: every map holds plain values keyed by ID. */
interface Stored {
	claims: Map<string, Record<string, unknown>>;
	retired: Map<string, Record<string, unknown>>;
	stale: Map<string, unknown>;
	sources: Map<string, Record<string, unknown>>;
	sourceStatus: Map<string, Record<string, unknown>>;
	/** Source ID to passage ID to the stored passage. */
	passages: Map<string, Map<string, { text: string; heading?: string }>>;
	topics: Map<string, unknown>;
	runs: Map<string, unknown>;
}

const emptyStored = (): Stored => ({
	claims: new Map(),
	retired: new Map(),
	stale: new Map(),
	sources: new Map(),
	sourceStatus: new Map(),
	passages: new Map(),
	topics: new Map(),
	runs: new Map(),
});

/** A claim as the Loro engine read it back: core, then retirement and stale flag. */
function claimOf(stored: Stored, id: string): Claim | undefined {
	const core = stored.claims.get(id);

	if (core === undefined) {
		return undefined;
	}

	const { at, ...retired } = (stored.retired.get(id) ?? {}) as { at?: string };
	const stale = stored.stale.get(id) as Claim["stale"];

	return {
		...core,
		status: "active",
		...retired,
		...(stale === undefined ? {} : { stale }),
		updated: at ?? stale?.since ?? (core["created"] as string),
	} as unknown as Claim;
}

const byPassageId = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

function sourceOf(stored: Stored, id: string): Source | undefined {
	const core = stored.sources.get(id);

	if (core === undefined) {
		return undefined;
	}

	const passages: Record<string, string> = {};
	const headings: Record<string, string> = {};

	for (const key of [...(stored.passages.get(id)?.keys() ?? [])].toSorted(byPassageId)) {
		const passage = stored.passages.get(id)?.get(key);

		if (passage !== undefined) {
			passages[key] = passage.text;

			if (passage.heading !== undefined) {
				headings[key] = passage.heading;
			}
		}
	}

	return {
		...core,
		status: "active",
		...stored.sourceStatus.get(id),
		passages,
		...(Object.keys(headings).length === 0 ? {} : { headings }),
	} as unknown as Source;
}

function recordOf(stored: Stored, kind: Kind, id: string) {
	switch (kind) {
		case "claims": {
			return claimOf(stored, id);
		}
		case "sources": {
			return sourceOf(stored, id);
		}
		case "topics": {
			return stored.topics.get(id);
		}
		case "runs": {
			return stored.runs.get(id);
		}
	}
}

function stateOf(stored: Stored): TierState {
	const of = <A>(keys: Iterable<string>, read: (id: string) => A | undefined) =>
		Object.fromEntries(
			[...keys].flatMap((id) => {
				const value = read(id);

				return value === undefined ? [] : [[id, value] as const];
			}),
		);

	return {
		claims: of(stored.claims.keys(), (id) => claimOf(stored, id)),
		sources: of(stored.sources.keys(), (id) => sourceOf(stored, id)),
		topics: of(stored.topics.keys(), (id) => stored.topics.get(id)) as TierState["topics"],
		runs: of(stored.runs.keys(), (id) => stored.runs.get(id)) as TierState["runs"],
	};
}

const isTranscript = (source: Source | undefined) => source?.kind === "transcript";

interface JsonChange {
	id: string;
	timestamp: number;
	lamport: number;
	msg: string | null;
	ops: { container: string; content: { type: string; key?: string; value?: unknown } }[];
}

interface PlannedCommit {
	readonly tier: Tier;
	readonly author: string;
	readonly timestamp: number;
	readonly message: string;
	/** Repo-relative note paths and their content right after this change. */
	readonly notes: Map<string, string>;
	/**
	 * The records behind the notes, as stored: scanned unescaped, since JSON escaping can split a
	 * token.
	 */
	readonly records: unknown[];
}

interface TierPlan {
	readonly tier: Tier;
	readonly commits: PlannedCommit[];
	/** Loro changes (after grouping) that touched only transcript sources, so made no commit. */
	readonly transcriptOnly: number;
	readonly changes: number;
	readonly final: TierState;
}

/**
 * Replays one tier's Loro history in causal order. Loro resolves a key written twice to the change
 * with the higher (lamport, peer), so applying changes sorted that way gives the same values.
 */
function planTier(tier: Tier, bytes: Uint8Array): TierPlan {
	const doc = LoroDoc.fromSnapshot(bytes);
	const json = doc.exportJsonUpdates() as unknown as { peers: string[]; changes: JsonChange[] };
	const peerNames = doc.getMap("peers").toJSON() as Record<string, string>;
	const peerOf = (change: JsonChange) => json.peers[Number(change.id.split("@")[1])] ?? "";
	const changes = json.changes.toSorted(
		(a, b) => a.lamport - b.lamport || (BigInt(peerOf(a)) < BigInt(peerOf(b)) ? -1 : 1),
	);
	// A big Loro commit can be split into several changes; consecutive ones that share peer, time and
	// message are one write.
	const groups: JsonChange[][] = [];

	for (const change of changes) {
		const last = groups.at(-1)?.at(-1);

		if (
			last !== undefined &&
			peerOf(last) === peerOf(change) &&
			last.timestamp === change.timestamp &&
			last.msg === change.msg
		) {
			groups.at(-1)?.push(change);
		} else {
			groups.push([change]);
		}
	}

	const stored = emptyStored();
	const commits: PlannedCommit[] = [];
	let transcriptOnly = 0;

	for (const group of groups) {
		const touched = new Map<string, [Kind, string]>();
		const touch = (kind: Kind, id: string) => touched.set(`${kind}/${id}`, [kind, id]);

		for (const op of group.flatMap((change) => change.ops)) {
			const map = /^cid:root-([A-Za-z]+):Map$/.exec(op.container)?.[1];
			const key = op.content.key ?? "";

			if (map === "meta" || map === "peers") {
				continue;
			}

			if (op.content.type !== "insert" || map === undefined) {
				throw new Error(`${tier}: unexpected op ${op.content.type} on ${op.container}`);
			}

			const value = op.content.value as Record<string, unknown>;

			switch (map) {
				case "claims":
				case "retired":
				case "stale": {
					stored[map].set(key, value);
					touch("claims", key);

					break;
				}
				case "sources":
				case "sourceStatus": {
					stored[map].set(key, value);
					touch("sources", key);

					break;
				}
				case "passages": {
					const [source = "", passage = ""] = key.split("#");
					const passages =
						stored.passages.get(source) ?? new Map<string, { text: string; heading?: string }>();

					passages.set(passage, value as { text: string; heading?: string });
					stored.passages.set(source, passages);
					touch("sources", source);

					break;
				}
				case "topics":
				case "runs": {
					stored[map].set(key, value);
					touch(map, key);

					break;
				}
				default: {
					throw new Error(`${tier}: unknown map ${map}`);
				}
			}
		}

		const notes = new Map<string, string>();
		const records: unknown[] = [];

		for (const [kind, id] of touched.values()) {
			const record = recordOf(stored, kind, id);

			if (record === undefined || (kind === "sources" && isTranscript(record as Source))) {
				continue;
			}

			records.push(record);
			notes.set(notePath(tier, kind, id), (render[kind] as (value: unknown) => string)(record));
		}

		const [first] = group;

		if (notes.size === 0 || first === undefined) {
			transcriptOnly++;
		} else {
			commits.push({
				tier,
				author: peerNames[peerOf(first)] ?? peerOf(first),
				timestamp: first.timestamp,
				message: first.msg ?? "",
				notes,
				records,
			});
		}
	}

	return { tier, commits, transcriptOnly, changes: groups.length, final: stateOf(stored) };
}

/** The tier as the Loro engine read it, straight from the document: the reference to verify against. */
function loroState(bytes: Uint8Array): TierState {
	const doc = LoroDoc.fromSnapshot(bytes);
	const stored = emptyStored();
	const read = (name: string) =>
		Object.entries(doc.getMap(name).toJSON() as Record<string, Record<string, unknown>>);

	for (const name of [
		"claims",
		"retired",
		"stale",
		"sources",
		"sourceStatus",
		"topics",
		"runs",
	] as const) {
		for (const [key, value] of read(name)) {
			stored[name].set(key, value);
		}
	}

	for (const [key, value] of read("passages")) {
		const [source = "", passage = ""] = key.split("#");
		const passages =
			stored.passages.get(source) ?? new Map<string, { text: string; heading?: string }>();

		passages.set(passage, value as { text: string; heading?: string });
		stored.passages.set(source, passages);
	}

	return stateOf(stored);
}

/** IDs in non-transcript records that name a transcript source, which the repo could not resolve. */
function transcriptReferences(states: Record<Tier, TierState>) {
	const all = new Map<string, Source>();

	for (const tier of tiers) {
		for (const source of Object.values(states[tier].sources)) {
			all.set(source.id, source);
		}
	}

	const found: string[] = [];

	for (const tier of tiers) {
		const state = states[tier];
		const refs = [
			...Object.values(state.claims).flatMap((claim) => claim.links.map((link) => link.target)),
			...Object.values(state.sources).flatMap((source) =>
				isTranscript(source)
					? []
					: [
							...(source.replacedBy === undefined ? [] : [source.replacedBy]),
							...(source.cites ?? []),
						],
			),
			...Object.values(state.runs).flatMap((run) => [
				...run.created,
				...run.updated,
				...run.reused,
				...run.stale,
				...(run.rechecks ?? []).map((check) => check.source),
			]),
		];

		found.push(...refs.filter((id) => isTranscript(all.get(id))).map((id) => `${tier}: ${id}`));
	}

	return found;
}

const readTiers = Effect.fnUntraced(function* (docs: string) {
	const fs = yield* FileSystem.FileSystem;
	const bytes = {} as Record<Tier, Uint8Array | undefined>;

	for (const tier of tiers) {
		const file = path.join(docs, `${tier}.loro`);

		bytes[tier] = (yield* fs.exists(file)) ? yield* fs.readFile(file) : undefined;
	}

	return bytes;
});

interface ImportResult {
	readonly commits: Record<Tier, number>;
	readonly changes: Record<Tier, number>;
	readonly transcriptOnlyChanges: Record<Tier, number>;
	readonly transcripts: Record<Tier, number>;
	/** Commits whose time was raised to their parent's, because a host's clock ran behind. */
	redated: number;
}

/** Imports every tier into an empty vault. Refuses a vault that already holds notes or transcripts. */
export const importLoro = Effect.fnUntraced(function* (docs: string) {
	const vault = yield* Vault;
	// The same repo the engine writes, on disk; its lock and HEAD checks still apply.
	const repo = yield* Repo.make(vault.root);
	const bytes = yield* readTiers(docs);
	const plans = tiers.flatMap((tier) => {
		const tierBytes = bytes[tier];

		return tierBytes === undefined ? [] : [planTier(tier, tierBytes)];
	});
	const finals = Object.fromEntries(
		tiers.map((tier) => [
			tier,
			plans.find((plan) => plan.tier === tier)?.final ?? {
				claims: {},
				sources: {},
				topics: {},
				runs: {},
			},
		]),
	) as Record<Tier, TierState>;
	const references = transcriptReferences(finals);

	if (references.length > 0) {
		return yield* new WriteRejected({
			message: `Records cite transcript sources, which leave the repo: ${references.join(", ")}`,
		});
	}

	// Loro history was scanned with the rules of its day; git keeps every commit, so everything the
	// import would commit or store is scanned again, and any hit refuses the whole import.
	const hits = plans.flatMap((plan) => [
		...plan.commits.flatMap((each, index) => {
			const rules = secretRules([each.message, ...each.notes.values(), ...strings(each.records)]);

			return rules.length === 0
				? []
				: [`${plan.tier} commit ${String(index + 1)}: ${rules.join(", ")}`];
		}),
		...Object.values(plan.final.sources)
			.filter(isTranscript)
			.flatMap((source) => {
				const rules = secretRules(strings(source));

				return rules.length === 0
					? []
					: [`${plan.tier} transcript ${source.id}: ${rules.join(", ")}`];
			}),
	]);

	if (hits.length > 0) {
		return yield* new WriteRejected({
			message: `The secret scan refuses parts of the Loro history; nothing was imported: ${hits.join("; ")}`,
		});
	}

	const result: ImportResult = {
		commits: { shared: 0, personal: 0, agent: 0 },
		changes: { shared: 0, personal: 0, agent: 0 },
		transcriptOnlyChanges: { shared: 0, personal: 0, agent: 0 },
		transcripts: { shared: 0, personal: 0, agent: 0 },
		redated: 0,
	};

	yield* Effect.scoped(
		Effect.gen(function* () {
			yield* repo.lock;

			if ((yield* repo.head) !== "new" || (yield* readTranscripts).length > 0) {
				return yield* new WriteRejected({ message: "import-loro needs an empty vault" });
			}

			const queues = plans.map((plan) => [...plan.commits]);
			let last = 0;

			for (;;) {
				// Oldest next commit across tiers; each tier keeps its own order.
				const next = queues
					.filter((queue) => queue.length > 0)
					.toSorted((a, b) => (a[0]?.timestamp ?? 0) - (b[0]?.timestamp ?? 0))[0]
					?.shift();

				if (next === undefined) {
					break;
				}

				if (next.timestamp < last) {
					result.redated++;
				}

				last = Math.max(last, next.timestamp);

				yield* repo.commit({
					stamp: yield* repo.head,
					notes: next.notes,
					message: next.message,
					author: next.author,
					seconds: next.timestamp,
				});

				result.commits[next.tier]++;
			}

			for (const plan of plans) {
				result.changes[plan.tier] = plan.changes;
				result.transcriptOnlyChanges[plan.tier] = plan.transcriptOnly;

				for (const source of Object.values(plan.final.sources).filter(isTranscript)) {
					yield* writeTranscript(vault.root, plan.tier, source);
					result.transcripts[plan.tier]++;
				}
			}
		}),
	);

	return result;
});

interface VerifyResult {
	readonly counts: Record<Tier, Record<string, number>>;
	readonly history: Record<Tier, { loroChanges: number; commits: number; transcriptOnly: number }>;
	readonly recall: { queries: number; claimMatches: number; passageMatches: number };
	readonly problems: string[];
}

const countsOf = (state: TierState, transcripts: readonly Source[]) => {
	const sources = [...Object.values(state.sources), ...transcripts];
	const byKind: Record<string, number> = {};

	for (const source of sources) {
		byKind[`sources.${source.kind}`] = (byKind[`sources.${source.kind}`] ?? 0) + 1;
	}

	return {
		claims: Object.keys(state.claims).length,
		sources: sources.length,
		...byKind,
		passages: sources.reduce((sum, source) => sum + Object.keys(source.passages).length, 0),
		topics: Object.keys(state.topics).length,
		runs: Object.keys(state.runs).length,
	};
};

/** Every row a query matches in an index, with no limit: what recall can draw from. */
function matches(file: string, table: "claim" | "passage", match: string) {
	const db = new DatabaseSync(file, { readOnly: true });

	try {
		const sql =
			table === "claim"
				? "SELECT id AS key FROM claim_fts WHERE claim_fts MATCH ?"
				: "SELECT source || '#' || passage AS key FROM passage_fts WHERE passage_fts MATCH ?";

		return db
			.prepare(sql)
			.all(match)
			.map((row) => String(row["key"]));
	} finally {
		db.close();
	}
}

/**
 * Checks the imported vault against the Loro files and the index the old engine built (`old` is the
 * old vault root): every record equal field by field, the same counts per tier, every Loro change
 * accounted for in history, and every recall query matching the same claims and passages.
 */
export const verifyImport = Effect.fnUntraced(function* (
	docs: string,
	old: string,
	queries: string,
) {
	const vault = yield* Vault;
	// The same repo the engine writes, on disk; its lock and HEAD checks still apply.
	const repo = yield* Repo.make(vault.root);
	const fs = yield* FileSystem.FileSystem;
	const bytes = yield* readTiers(docs);
	const view = yield* vault.view;
	const transcripts = yield* readTranscripts;
	const problems: string[] = [];
	const counts = {} as VerifyResult["counts"];
	const history = {} as VerifyResult["history"];

	for (const tier of tiers) {
		const tierBytes = bytes[tier];
		const reference = tierBytes === undefined ? undefined : loroState(tierBytes);
		const now = view.tiers[tier];
		const stored = transcripts.filter((each) => each.tier === tier).map((each) => each.source);

		if (reference === undefined) {
			continue;
		}

		const loroTranscripts = Object.values(reference.sources).filter(isTranscript);
		const expected = {
			...reference,
			sources: Object.fromEntries(
				Object.entries(reference.sources).filter(([, source]) => !isTranscript(source)),
			),
		};

		for (const kind of kinds) {
			const ids = new Set([...Object.keys(expected[kind]), ...Object.keys(now[kind])]);

			for (const id of ids) {
				if (!isDeepStrictEqual(expected[kind][id], now[kind][id])) {
					problems.push(`${tier} ${kind} ${id} differs from Loro`);
				}
			}
		}

		const byId = new Map(stored.map((source) => [source.id, source]));

		for (const source of loroTranscripts) {
			if (!isDeepStrictEqual(source, byId.get(source.id))) {
				problems.push(`${tier} transcript ${source.id} differs from Loro`);
			}
		}

		if (byId.size !== loroTranscripts.length) {
			problems.push(
				`${tier}: ${String(byId.size)} transcripts stored, Loro has ${String(loroTranscripts.length)}`,
			);
		}

		const before = countsOf(expected, loroTranscripts);
		const after = countsOf(now, stored);

		counts[tier] = after;

		if (!isDeepStrictEqual(before, after)) {
			problems.push(
				`${tier} counts differ: Loro ${JSON.stringify(before)}, now ${JSON.stringify(after)}`,
			);
		}

		const plan = planTier(tier, tierBytes ?? new Uint8Array());
		const log = yield* repo.log(tier);
		const planned = plan.commits.map((each) => [each.author, each.message]);
		const committed = log.map((each) => [each.author, each.message]);

		history[tier] = {
			loroChanges: plan.changes,
			commits: log.length,
			transcriptOnly: plan.transcriptOnly,
		};

		if (plan.changes !== log.length + plan.transcriptOnly) {
			problems.push(
				`${tier}: ${String(plan.changes)} Loro changes, ${String(log.length)} commits and ${String(plan.transcriptOnly)} transcript-only changes`,
			);
		}

		if (!isDeepStrictEqual(planned, committed)) {
			problems.push(`${tier}: commit authors or messages differ from Loro's changes`);
		}

		if (!isDeepStrictEqual(plan.final, reference)) {
			problems.push(`${tier}: replaying Loro's changes does not give Loro's state`);
		}
	}

	const lines = (yield* fs.readFileString(queries))
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const recall = { queries: lines.length, claimMatches: 0, passageMatches: 0 };
	const sorted = (keys: string[]) => keys.toSorted();

	for (const query of lines) {
		const match = ftsQuery(query);

		if (match === "") {
			continue;
		}

		const oldClaims = sorted(matches(indexPath(old), "claim", match));
		const newClaims = sorted(matches(indexPath(vault.root), "claim", match));
		const oldPassages = sorted(matches(indexPath(old), "passage", match));
		const newPassages = sorted([
			...matches(indexPath(vault.root), "passage", match),
			...((yield* fs.exists(transcriptIndexPath(vault.root)))
				? matches(transcriptIndexPath(vault.root), "passage", match)
				: []),
		]);

		recall.claimMatches += newClaims.length;
		recall.passageMatches += newPassages.length;

		if (!isDeepStrictEqual(oldClaims, newClaims)) {
			problems.push(
				`recall "${query}": claims differ (${String(oldClaims.length)} before, ${String(newClaims.length)} after)`,
			);
		}

		if (!isDeepStrictEqual(oldPassages, newPassages)) {
			problems.push(
				`recall "${query}": passages differ (${String(oldPassages.length)} before, ${String(newPassages.length)} after)`,
			);
		}
	}

	return { counts, history, recall, problems } satisfies VerifyResult;
});
