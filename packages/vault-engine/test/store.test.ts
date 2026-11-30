import { execFileSync } from "node:child_process";
import path from "node:path";

import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, FileSystem } from "effect";

import { Repo } from "../src/store.ts";

const repo = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;

	return { fs, store: yield* Repo.make(yield* fs.makeTempDirectory(), "test-host") };
});

const commit = (stamp: string, file: string, content: string, seconds = 100) => ({
	stamp,
	notes: new Map([[file, content]]),
	message: `write ${content}`,
	author: "janet@test-host",
	seconds,
});

describe("vault repo", () => {
	it.effect(
		"commits only on the HEAD a write started from, in time order, and never a dirty tree",
		() =>
			Effect.gen(function* () {
				const { fs, store } = yield* repo;

				yield* store.commit(commit("new", "shared/topics/t-a.md", "one", 200));

				const first = yield* store.head;

				yield* store.commit(commit(first, "shared/topics/t-a.md", "two", 100));

				const refused = yield* Effect.flip(
					store.commit(commit(first, "shared/topics/t-a.md", "three")),
				);

				expect(refused.message).toMatch(/changed during this write/);
				expect((yield* store.read(yield* store.head)).get("shared/topics/t-a.md")).toBe("two");
				expect((yield* store.read(first)).get("shared/topics/t-a.md")).toBe("one");

				// A commit whose clock ran behind is dated at its parent's time, so history stays in order.
				expect((yield* store.log("shared")).map((each) => [each.timestamp, each.message])).toEqual([
					[200, "write one"],
					[200, "write two"],
				]);

				expect(yield* store.log("personal")).toEqual([]);

				// Obsidian and file browsers leave their own files beside the tiers; those are not edits.
				yield* fs.makeDirectory(path.join(store.dir, ".obsidian"));
				yield* fs.writeFileString(path.join(store.dir, ".obsidian/workspace.json"), "{}");
				yield* fs.writeFileString(path.join(store.dir, ".DS_Store"), "");
				yield* store.commit(commit(yield* store.head, "shared/topics/t-c.md", "three"));

				yield* fs.writeFileString(path.join(store.dir, "shared/topics/t-a.md"), "hand edit");

				expect(
					(yield* Effect.flip(store.commit(commit(yield* store.head, "shared/topics/t-b.md", "x"))))
						.message,
				).toMatch(/uncommitted changes/);
			}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.effect("pushes each commit to origin and pulls before a write", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const bare = yield* fs.makeTempDirectory();
			const root = yield* fs.makeTempDirectory();

			execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);

			const store = yield* Repo.make(root, "test-host");

			execFileSync("git", ["-C", store.dir, "remote", "add", "origin", bare]);
			yield* store.commit(commit("new", "agent/topics/t-a.md", "one"));

			expect(
				execFileSync("git", ["-C", bare, "log", "--format=%s", "main"], { encoding: "utf8" }),
			).toBe("write one\n");

			yield* store.pull;
			expect(yield* store.log()).toHaveLength(1);
		}).pipe(Effect.provide(NodeServices.layer)),
	);

	it.live("makes a second writer wait for the lock, and clears a lock left by a dead process", () =>
		Effect.gen(function* () {
			const { fs, store } = yield* repo;
			const { lockFile } = store;
			const order: string[] = [];
			const held = yield* Deferred.make<true>();
			const first = yield* Effect.scoped(
				Effect.gen(function* () {
					yield* store.lock;
					yield* Deferred.succeed(held, true);
					yield* Effect.sleep("100 millis");
					order.push("first");
				}),
			).pipe(Effect.forkChild);

			yield* Deferred.await(held);

			yield* Effect.scoped(
				store.lock.pipe(Effect.andThen(Effect.sync(() => order.push("second")))),
			);

			yield* Fiber.join(first);

			expect(order).toEqual(["first", "second"]);
			expect(yield* fs.exists(lockFile)).toBe(false);

			yield* fs.writeFileString(lockFile, "test-host:2147483646:stale");
			yield* Effect.scoped(store.lock);
			expect(yield* fs.exists(lockFile)).toBe(false);
		}).pipe(Effect.provide(NodeServices.layer)),
	);
});
