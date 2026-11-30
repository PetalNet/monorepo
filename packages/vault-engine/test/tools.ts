import { execFileSync } from "node:child_process";
import path from "node:path";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Layer } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { TestClock } from "effect/testing";

import { Vault } from "../src/engine.ts";
import type { NewClaim, Tx, VaultShape } from "../src/engine.ts";
import { Cite } from "../src/research.ts";
import type { Tier } from "../src/schema.ts";
import { Repo } from "../src/store.ts";

const files = <A>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, PlatformError>) =>
	Effect.flatMap(FileSystem.FileSystem, use).pipe(Effect.orDie);

export const tempDir = files((fs) => fs.makeTempDirectory({ prefix: "vault-engine-" }));
export const readText = (...parts: string[]) =>
	files((fs) => fs.readFileString(path.join(...parts)));
export const writeText = (file: string, text: string) =>
	files((fs) => fs.writeFileString(file, text));
export const exists = (...parts: string[]) => files((fs) => fs.exists(path.join(...parts)));
export const remove = (file: string) => files((fs) => fs.remove(file));

export const NOON = Date.parse("2026-11-17T12:00:00.000Z");

/** A vault in a fresh folder, writing as `agent` on `test-host`. */
export const vaultAt = (root?: string, agent = "janet") =>
	Effect.gen(function* () {
		const dir = root ?? (yield* tempDir);

		return yield* Vault.make({ root: dir, agent, host: "test-host" }).pipe(
			Effect.provide(Repo.layer(dir, "test-host")),
		);
	});

/**
 * A test with a fresh vault provided as the `Vault` service, the clock at noon on 2026-11-17 and no
 * vault-cite command, so any capture that would fetch fails.
 */
export const test = (
	name: string,
	body: () => Effect.Effect<void, unknown, Vault | Cite | NodeServices.NodeServices>,
	timeout?: number,
) => {
	it.effect(
		name,
		() =>
			TestClock.setTime(NOON).pipe(
				Effect.andThen(body),
				Effect.provide(
					Layer.mergeAll(
						Layer.effect(
							Vault,
							Effect.suspend(() => vaultAt()),
						),
						Cite.layer([]),
					).pipe(Layer.provideMerge(NodeServices.layer)),
				),
			),
		timeout,
	);
};

/** Runs one write on the provided vault. */
export const write = <A, E, R>(
	tier: Tier,
	body: (tx: Tx) => Effect.Effect<A, E, R>,
	message = "test",
) => Effect.flatMap(Vault, (vault) => vault.transact(tier, message, body));

export const state = (tier: Tier) =>
	Effect.flatMap(Vault, (vault) => Effect.map(vault.view, (view) => view.tiers[tier]));

/** Everything the repo holds for a tier, history and commit messages included, as text. */
export const stored = (tier: Tier, vault?: VaultShape) =>
	Effect.map(vault === undefined ? Vault : Effect.succeed(vault), (found) => {
		try {
			return execFileSync("git", ["-C", found.repo, "log", "-p", "--format=%B", "--", `${tier}/`], {
				encoding: "utf8",
				maxBuffer: 1 << 30,
			});
		} catch {
			return "";
		}
	});

export const SOURCE = "src-0123456789abcdef0123";
export const OTHER = "src-aaaaaaaaaaaaaaaaaaaa";
export const TOPIC = "t-note-granularity";

/** A topic and a captured source with one passage, the minimum a sourced claim needs. */
export const seed = (tx: Tx, source = SOURCE) =>
	Effect.gen(function* () {
		yield* tx.putTopic({
			id: TOPIC,
			title: "Note granularity",
			summary: "How big a vault note should be.",
			headings: ["Retrieval unit"],
		});

		yield* tx.putSource({
			id: source,
			kind: "capture",
			title: "Dense X Retrieval",
			url: `https://example.org/${source}`,
			sourceType: "PRIMARY",
			captured: "2026-11-01T00:00:00.000Z",
			passages: { p1: "Proposition indexing raises Recall@5." },
		});
	});

export const seeded = write("shared", seed, "seed");

export const claimInput = (text: string, source = SOURCE) => ({
	text,
	topic: TOPIC,
	heading: "Retrieval unit",
	links: [{ rel: "supports" as const, target: source, passage: "p1" }],
	sourceType: "PRIMARY" as const,
});

/** Adds one claim in its own write, the way `remember` does. */
export const addClaim = (tier: Tier, input: NewClaim) =>
	write(tier, (tx) => tx.addClaim(input), `add claim in ${input.topic}`);

/** One test per case; `%s` in the name is replaced by the case's first value. */
export const testEach =
	(cases: readonly (readonly [label: string, text: string])[]) =>
	(
		name: string,
		body: (
			label: string,
			text: string,
		) => Effect.Effect<void, unknown, Vault | Cite | NodeServices.NodeServices>,
	) => {
		for (const [label, text] of cases) {
			test(name.replace("%s", label), () => body(label, text));
		}
	};
