import { Effect, Schema } from "effect";

import { recallClaims, recallPassages } from "./recall.ts";
import { Text } from "./schema.ts";

export const RecallCases = Schema.NonEmptyArray(
	Schema.Struct({
		query: Text,
		list: Schema.Literals(["claims", "passages"]),
		/** Alternative citations for the same answer: claim ID, source ID or source#^passage. */
		answers: Schema.NonEmptyArray(Text),
	}),
);

/** Recall exposes two separate ranked lists. Grade only the one the case asks for. */
export const evaluateRecall = Effect.fnUntraced(function* (
	cases: typeof RecallCases.Type,
	k: number,
) {
	let first = 0;
	let hits = 0;
	let reciprocal = 0;

	for (const { query, list, answers } of cases) {
		const index =
			list === "claims"
				? (yield* recallClaims(query, { k })).findIndex((hit) => answers.includes(hit.id))
				: (yield* recallPassages(query, { k })).findIndex(
						(hit) =>
							answers.includes(hit.source) || answers.includes(`${hit.source}#^${hit.passage}`),
					);

		if (index >= 0) {
			hits++;
			reciprocal += 1 / (index + 1);

			if (index === 0) {
				first++;
			}
		}
	}

	return {
		questions: cases.length,
		k,
		recallAt1: first / cases.length,
		recallAtK: hits / cases.length,
		mrrAtK: reciprocal / cases.length,
	};
});
