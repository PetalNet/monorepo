import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect } from "@effect/vitest";
import { Effect } from "effect";
import { LoroDoc } from "loro-crdt";

import { Vault } from "../src/engine.ts";
import { importLoro, verifyImport } from "../src/import-loro.ts";
import { parse, render } from "../src/notes.ts";
import { indexPath, recallPassages, reindex, transcriptIndexPath } from "../src/recall.ts";
import { reindexTranscripts } from "../src/transcripts.ts";
import { tempDir, test } from "./tools.ts";

const CLAIM = "c-abcd1234";
const SOURCE = "src-0123456789abcdef0123";
const TRANSCRIPT = "doc-feedfacefeedface";

/** A tier document in the old engine's layout, written by two agents. */
function legacyShared() {
	const doc = new LoroDoc();
	const peer = (id: bigint, name: string) => {
		doc.setPeerId(id);
		doc.setRecordTimestamp(true);
		doc.setChangeMergeInterval(-1);
		doc.getMap("peers").set(doc.peerIdStr, name);
	};

	peer(11n, "janet@dot14");
	doc.getMap("meta").set("tier", "shared");

	doc.getMap("topics").set("t-notes", {
		id: "t-notes",
		title: "Notes",
		summary: "How notes work.",
		headings: ["Size"],
	});

	doc.getMap("sources").set(SOURCE, {
		id: SOURCE,
		kind: "capture",
		title: "Dense X Retrieval",
		url: "https://example.org/x",
		sourceType: "PRIMARY",
		captured: "2026-11-01T00:00:00.000Z",
		agent: "janet",
	});

	// Passage text that looks like the note format must come back as text.
	doc.getMap("passages").set(`${SOURCE}#p1`, {
		text: "Proposition indexing raises recall.\n\n^p2\n%% passage {} %%\n---",
		heading: "Results",
	});

	doc.getMap("passages").set(`${SOURCE}#p10`, { text: "Tenth." });
	doc.commit({ message: "seed", timestamp: 1_000 });

	peer(22n, "scout@202");

	doc.getMap("claims").set(CLAIM, {
		id: CLAIM,
		text: "Small units [[need]] context.",
		topic: "t-notes",
		heading: "Size",
		links: [{ rel: "supports", target: SOURCE, passage: "p1" }],
		sourceType: "PRIMARY",
		created: "2026-11-02T00:00:00.000Z",
		agent: "scout",
	});

	doc.commit({ message: "add claim", timestamp: 2_000 });

	peer(11n, "janet@dot14");

	doc.getMap("retired").set(CLAIM, {
		status: "retracted",
		reason: "wrong",
		at: "2026-11-03T00:00:00.000Z",
	});

	doc.commit({ message: "retract", timestamp: 3_000 });

	return doc.export({ mode: "snapshot" });
}

function legacyPersonal() {
	const doc = new LoroDoc();

	doc.setPeerId(33n);
	doc.setRecordTimestamp(true);
	doc.getMap("peers").set(doc.peerIdStr, "janet@dot14");

	doc.getMap("sources").set(TRANSCRIPT, {
		id: TRANSCRIPT,
		kind: "transcript",
		title: "Transcript 2026-11-27 session 291069fa",
		origin: "dot14:/x.jsonl",
		sourceType: "PRIMARY",
		captured: "2026-11-27T03:04:40.000Z",
		agent: "janet",
	});

	doc.getMap("passages").set(`${TRANSCRIPT}#t1`, {
		text: "05:16:07 synapse_auto_compressor finished",
		heading: "291069fa 2026-11-27T05:16:07Z",
	});

	doc.commit({ message: "ingest 1 transcript sources", timestamp: 1_500 });

	return doc.export({ mode: "snapshot" });
}

/** The old engine kept every passage in one index; build that from the two the new one keeps. */
function oldIndex(root: string, out: string) {
	mkdirSync(out, { recursive: true });
	copyFileSync(indexPath(root), indexPath(out));

	const db = new DatabaseSync(indexPath(out));

	db.exec(`ATTACH '${transcriptIndexPath(root)}' AS t;
		INSERT INTO passage SELECT * FROM t.passage;
		INSERT INTO passage_fts SELECT * FROM t.passage_fts;`);

	db.close();
}

describe("import from Loro", () => {
	test("copies every record and change, moves transcripts out of the repo, and verifies", () =>
		Effect.gen(function* () {
			const vault = yield* Vault;
			const docs = path.join(yield* tempDir, "docs");
			const queries = path.join(docs, "queries.txt");

			mkdirSync(docs);
			writeFileSync(path.join(docs, "shared.loro"), legacyShared());
			writeFileSync(path.join(docs, "personal.loro"), legacyPersonal());
			writeFileSync(queries, "proposition recall\nsmall units context\nsynapse compressor\n");

			const result = yield* importLoro(docs);

			expect(result).toMatchObject({
				commits: { shared: 3, personal: 0, agent: 0 },
				transcriptOnlyChanges: { personal: 1 },
				transcripts: { personal: 1 },
			});

			const shared = (yield* vault.view).tiers.shared;

			expect(shared.claims[CLAIM]).toMatchObject({
				status: "retracted",
				reason: "wrong",
				updated: "2026-11-03T00:00:00.000Z",
				text: "Small units [[need]] context.",
			});

			expect(Object.keys(shared.sources[SOURCE]?.passages ?? {})).toEqual(["p1", "p10"]);
			expect((yield* vault.view).tiers.personal.sources).toEqual({});

			expect(
				(yield* vault.history("shared")).map((each) => [each.agent, each.timestamp, each.message]),
			).toEqual([
				["janet@dot14", 1_000, "seed"],
				["scout@202", 2_000, "add claim"],
				["janet@dot14", 3_000, "retract"],
			]);

			expect((yield* vault.at("shared", new Date(2_500_000))).claims[CLAIM]?.status).toBe("active");

			yield* reindex;
			yield* reindexTranscripts;
			expect((yield* recallPassages("synapse_auto_compressor"))[0]?.source).toBe(TRANSCRIPT);

			const old = path.join(yield* tempDir, "old");

			oldIndex(vault.root, old);

			expect(yield* verifyImport(docs, old, queries)).toMatchObject({
				problems: [],
				counts: { shared: { claims: 1, sources: 1, passages: 2 }, personal: { sources: 1 } },
				history: { shared: { loroChanges: 3, commits: 3 }, personal: { transcriptOnly: 1 } },
			});

			// A passage the new indexes lack is caught.
			const db = new DatabaseSync(indexPath(old));

			db.prepare("INSERT INTO passage_fts VALUES(?,?,?,?)").run("src-x", "p1", "proposition", "");
			db.close();

			expect((yield* verifyImport(docs, old, queries)).problems).toEqual([
				'recall "proposition recall": passages differ (2 before, 1 after)',
			]);
		}));

	test("refuses history the secret scan would refuse today, and imports nothing", () =>
		Effect.gen(function* () {
			const docs = path.join(yield* tempDir, "docs");
			const doc = new LoroDoc();

			doc.setRecordTimestamp(true);

			doc.getMap("topics").set("t-leak", {
				id: "t-leak",
				title: "Leak",
				summary: `token ${["ghp", "_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join("")}`,
				headings: [],
			});

			doc.commit({ message: "old write", timestamp: 1_000 });
			mkdirSync(docs);
			writeFileSync(path.join(docs, "agent.loro"), doc.export({ mode: "snapshot" }));

			expect((yield* Effect.flip(importLoro(docs))).message).toMatch(
				/secret scan refuses .*agent commit 1: github-pat/,
			);

			expect(yield* (yield* Vault).history("agent")).toEqual([]);
		}));

	test("refuses a vault that already holds notes", () =>
		Effect.gen(function* () {
			const docs = path.join(yield* tempDir, "docs");

			mkdirSync(docs);
			writeFileSync(path.join(docs, "shared.loro"), legacyShared());
			yield* importLoro(docs);

			expect((yield* Effect.flip(importLoro(docs))).message).toMatch(/needs an empty vault/);
		}));
});

describe("notes", () => {
	test("read back exactly the record they were written from", () =>
		Effect.sync(() => {
			const run = {
				id: "run-2026-11-30-notes",
				question: "What [[is]] a note?",
				summary: "Line one.\n\n---\nLine three.",
				date: "2026-11-30T00:00:00.000Z",
				agent: "janet",
				topics: ["t-notes"],
				answer: [CLAIM],
				created: [SOURCE],
				updated: [],
				reused: [],
				stale: [],
				gaps: [{ ref: "x", reason: "y" }],
			};

			expect(parse.runs(run.id, render.runs(run))).toEqual(run);

			expect(() =>
				parse.runs(run.id, render.runs(run).replace("---\n", '---\nunknown: "x"\n')),
			).toThrow(/unknown frontmatter unknown/);
		}));
});
