import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { Vault } from "../src/engine.ts";
import { indexTranscripts, recallClaims, recallPassages, reindexMemory } from "../src/recall.ts";
import { TOPIC, test, write } from "./tools.ts";

const memoryDir = (root: string) => path.join(root, "notes", "memory");

const git = (dir: string, ...args: string[]) =>
	execFileSync("git", ["-C", dir, ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	}).trim();

/** A janet-memory checkout at notes/memory with these notes committed; returns its commit. */
function checkout(root: string, notes: Record<string, string>) {
	const dir = memoryDir(root);

	mkdirSync(dir, { recursive: true });

	if (!execFileSync("ls", ["-a", dir], { encoding: "utf8" }).includes(".git")) {
		git(dir, "init", "-q", "-b", "master");
	}

	for (const [name, text] of Object.entries(notes)) {
		if (text === "") {
			rmSync(path.join(dir, name));
		} else {
			writeFileSync(path.join(dir, name), text);
		}
	}

	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "notes");

	return git(dir, "rev-parse", "HEAD");
}

const OPS = "# dot14 ops\n\n## Killing processes\n\nNever run broad pkill on the shared host.\n";

const topic = write("agent", (tx) =>
	tx.putTopic({
		id: TOPIC,
		title: "Host safety",
		summary: "Shared host rules.",
		headings: ["Ops"],
	}),
);

const memoryClaim = (target: string) => ({
	text: "Broad pkill is banned on dot14.",
	topic: TOPIC,
	heading: "Ops",
	links: [{ rel: "source" as const, target }],
	sourceType: "PRIMARY" as const,
});

describe("memory read in place", () => {
	test("indexes the checkout's notes, cited by path and commit, and never commits them", () =>
		Effect.gen(function* () {
			const vault = yield* Vault;
			const commit = checkout(vault.root, {
				"dot14-ops.md": OPS,
				"AGENTS.md": "# Rules\n\nWrite pkill notes carefully.\n",
			});

			expect(yield* reindexMemory).toMatchObject({ commit, notes: 1, passages: 2 });

			const [hit, ...rest] = yield* recallPassages("pkill");

			expect(rest).toEqual([]);

			expect(hit).toMatchObject({
				source: "memory/dot14-ops",
				passage: "s2",
				tier: "agent",
				kind: "memory",
				title: `dot14 ops (memory/dot14-ops.md @ ${commit.slice(0, 7)})`,
				heading: "dot14 ops > Killing processes",
			});

			expect(yield* recallPassages("pkill", { tiers: ["shared"] })).toEqual([]);

			yield* indexTranscripts([
				{
					tier: "personal",
					source: {
						id: "episode",
						kind: "transcript",
						sourceType: "PRIMARY",
						status: "active",
						title: "Episode",
						captured: "2026-11-01T00:00:00Z",
						agent: "janet",
						passages: { t1: "pkill pkill pkill" },
					},
				},
			]);

			expect((yield* recallPassages("pkill")).map((row) => row.kind)).toEqual([
				"memory",
				"transcript",
			]);

			// The vault repo never sees the checkout, and a write beside it still commits.
			yield* topic;
			expect(git(vault.repo, "status", "--porcelain")).toBe("");
			expect(git(vault.repo, "ls-files")).not.toContain("memory/");
		}));

	test("lets an agent claim cite a memory note that exists, and only an agent claim", () =>
		Effect.gen(function* () {
			const vault = yield* Vault;

			checkout(vault.root, { "dot14-ops.md": OPS });
			yield* topic;

			yield* write("shared", (tx) =>
				tx.putTopic({ id: TOPIC, title: "Host safety", summary: "s", headings: ["Ops"] }),
			);

			const claim = yield* write("agent", (tx) => tx.addClaim(memoryClaim("memory/dot14-ops")));

			expect(
				yield* Effect.exit(write("agent", (tx) => tx.addClaim(memoryClaim("memory/nope")))),
			).toMatchObject({ _tag: "Failure" });

			expect(
				Exit.isFailure(
					yield* Effect.exit(write("shared", (tx) => tx.addClaim(memoryClaim("memory/dot14-ops")))),
				),
			).toBe(true);

			// The note in the repo is an Obsidian link into the checkout.
			expect(git(vault.repo, "show", `HEAD:agent/claims/${claim.id}.md`)).toContain(
				"- source:: [[memory/dot14-ops]]",
			);

			yield* reindexMemory;

			expect((yield* recallClaims("pkill"))[0]).toMatchObject({
				id: claim.id,
				freshness: "fresh",
				sources: [{ id: "memory/dot14-ops", rel: "source", freshness: "fresh" }],
			});

			// Gone from master: the claim stays, and its memory source reads as retracted.
			checkout(vault.root, { "dot14-ops.md": "" });
			yield* reindexMemory;
			expect((yield* recallPassages("pkill")).map((hit) => hit.kind)).not.toContain("memory");

			expect((yield* recallClaims("pkill"))[0]).toMatchObject({
				id: claim.id,
				freshness: "stale",
				sources: [{ id: "memory/dot14-ops", freshness: "retracted" }],
			});
		}));

	test("indexes the commit, not working-tree edits, and keeps a flagged title out", () =>
		Effect.gen(function* () {
			const vault = yield* Vault;
			// Built at run time, so this file holds no token shape a scanner would flag.
			const token = ["ghp", "_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join("");

			checkout(vault.root, {
				"dot14-ops.md": OPS,
				"leaky.md": `harmless body\n\n# key ${token}\n`,
			});

			writeFileSync(
				path.join(memoryDir(vault.root), "dot14-ops.md"),
				"# dot14 ops\n\nuncommitted zebra\n",
			);

			yield* reindexMemory;

			expect(yield* recallPassages("zebra")).toEqual([]);
			expect((yield* recallPassages("pkill"))[0]?.source).toBe("memory/dot14-ops");

			const leaky = yield* recallPassages("harmless");

			expect(leaky.map((hit) => hit.title)).toEqual([
				expect.stringMatching(/^leaky \(memory\/leaky\.md @ /),
			]);

			expect(JSON.stringify(leaky)).not.toContain(token);
		}));
});
