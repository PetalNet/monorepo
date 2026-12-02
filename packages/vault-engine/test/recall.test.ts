import { describe, expect } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import { Vault } from "../src/engine.ts";
import { evaluateRecall } from "../src/recall-eval.ts";
import { logRecall, recallClaims, reindex, renderCard } from "../src/recall.ts";
import { SOURCE, TOPIC, claimInput, readText, seed, test, write } from "./tools.ts";

describe("recall", () => {
	test("grades first relevant rank and counts a miss in the denominator", () =>
		Effect.gen(function* () {
			const claim = yield* write("shared", (tx) =>
				seed(tx).pipe(Effect.andThen(tx.addClaim(claimInput("Sandstone.")))),
			);

			yield* write("shared", (tx) => tx.addClaim(claimInput("Sandstone and obsidian.")));
			yield* reindex;

			const cases = [
				{ query: "sandstone obsidian", list: "claims", answers: [claim.id] },
				{ query: "xylophone", list: "claims", answers: [claim.id] },
			] as const;

			expect(yield* evaluateRecall(cases, 2)).toEqual({
				questions: 2,
				k: 2,
				recallAt1: 0,
				recallAtK: 0.5,
				mrrAtK: 0.25,
			});
		}));

	test("finds a claim by its note title and heading, not only its own words", () =>
		Effect.gen(function* () {
			const claim = yield* write("shared", (tx) =>
				seed(tx).pipe(Effect.andThen(tx.addClaim(claimInput("Propositions beat passages.")))),
			);

			yield* reindex;

			expect((yield* recallClaims("granularity"))[0]).toMatchObject({
				id: claim.id,
				title: "Note granularity",
				heading: "Retrieval unit",
			});

			expect(yield* recallClaims("kubernetes")).toEqual([]);
		}));

	test("returns each claim with its source and that source's freshness", () =>
		Effect.gen(function* () {
			const claim = yield* write("shared", (tx) =>
				seed(tx).pipe(Effect.andThen(tx.addClaim(claimInput("Propositions beat passages.")))),
			);

			yield* reindex;

			const [fresh] = yield* recallClaims("propositions");

			expect(fresh && renderCard(fresh)).toBe(
				`[${claim.id}] Note granularity > Retrieval unit: Propositions beat passages. | PRIMARY, fresh | supports Dense X Retrieval (${SOURCE}, 2026-11-01, fresh)`,
			);

			yield* TestClock.setTime(Date.parse("2028-01-01T00:00:00.000Z"));
			yield* reindex;

			expect((yield* recallClaims("propositions"))[0]).toMatchObject({
				freshness: "stale",
				sources: [{ id: SOURCE, freshness: "stale" }],
			});

			yield* (yield* Vault).retireSource(SOURCE, { status: "retracted", reason: "withdrawn" });
			yield* reindex;
			expect((yield* recallClaims("propositions"))[0]?.freshness).toBe("flagged");
		}));

	test("leaves superseded claims out unless asked, and filters tiers before the limit", () =>
		Effect.gen(function* () {
			const old = yield* write("shared", (tx) =>
				seed(tx).pipe(Effect.andThen(tx.addClaim(claimInput("Propositions always win.")))),
			);

			yield* write("shared", (tx) =>
				tx.replaceClaim(old.id, claimInput("Propositions win for unsupervised retrievers.")),
			);

			yield* write("agent", (tx) =>
				tx.putTopic({ id: TOPIC, title: "Agent notes", summary: "Agent.", headings: [] }).pipe(
					Effect.andThen(
						tx.addClaim({
							...claimInput("One mention of propositions."),
							links: [],
							sourceType: "GUESS",
						}),
					),
				),
			);

			yield* reindex;

			expect(
				(yield* recallClaims("propositions", { tiers: ["shared"] })).map((card) => card.status),
			).toEqual(["active"]);

			expect(
				yield* recallClaims("propositions", { tiers: ["shared"], includeInactive: true }),
			).toHaveLength(2);

			expect(
				(yield* recallClaims("propositions", { k: 1, tiers: ["agent"] })).map((card) => card.tier),
			).toEqual(["agent"]);
		}));

	test("logs what a recall returned, without the text of a query that carries a credential", () =>
		Effect.gen(function* () {
			yield* logRecall("note size", ["c-aaaaaaaa"]);
			yield* TestClock.adjust("1 second");
			yield* logRecall(`use ghp_${"a1B2".repeat(9)} to push`, []);

			expect(
				(yield* readText((yield* Vault).root, "log/recall.jsonl"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as unknown),
			).toEqual([
				{ ts: "2026-11-17T12:00:00.000Z", agent: "janet", query: "note size", ids: ["c-aaaaaaaa"] },
				{ ts: "2026-11-17T12:00:01.000Z", agent: "janet", query: null, ids: [] },
			]);
		}));
});
