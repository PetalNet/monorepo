import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer } from "effect";

import { CurrentUser } from "../src/lib/server/current-user.ts";
import { GitHub } from "../src/lib/server/github.ts";
import { Interdiffs } from "../src/lib/server/interdiff.ts";

const numbered = (over: Record<number, string> = {}) =>
	Array.from({ length: 30 }, (_, index) => over[index] ?? `line ${index.toString()}`).join("\n");

/** A pull request branch, and a base branch that moves, in a local repository git can fetch. */
const fixture = (root: string) => {
	const directory = path.join(root, "remote", "owner", "repo");

	mkdirSync(directory, { recursive: true });

	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
			cwd: directory,
			encoding: "utf8",
		}).trim();
	const commitOn = (parent: string | null, files: Record<string, string>) => {
		if (parent !== null) {
			git("checkout", "--quiet", "--detach", parent);
		}

		for (const [name, content] of Object.entries(files)) {
			writeFileSync(path.join(directory, name), content);
		}

		git("add", "--all");
		git("commit", "--quiet", "--allow-empty", "--message", "change");

		return git("rev-parse", "HEAD");
	};

	git("init", "--quiet");
	git("config", "uploadpack.allowAnySHA1InWant", "true");
	git("config", "uploadpack.allowFilter", "true");

	const oldBase = commitOn(null, { "a.txt": numbered(), "b.txt": "base\n" });
	const newBase = commitOn(oldBase, { "b.txt": "base moved\n" });

	return { commitOn, newBase, oldBase };
};

const setup = Effect.gen(function* () {
	const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
	const { commitOn, newBase, oldBase } = fixture(root);

	const compare = (before: string, after: string, bases: readonly string[]) =>
		Effect.flatMap(Interdiffs, (interdiffs) =>
			interdiffs.load({ owner: "owner", repo: "repo", number: 1, before, after }),
		).pipe(
			Effect.provideService(CurrentUser, { login: "me", avatarUrl: null, token: "unused" }),
			Effect.provide(
				Interdiffs.layer({
					cache: path.join(root, "cache"),
					remote: `file://${path.join(root, "remote")}`,
				}).pipe(
					Layer.provide(
						Layer.mock(GitHub, {
							pull: () => Effect.succeed({ title: "Title", repoId: 1, bases }),
						}),
					),
				),
			),
		);

	return { commitOn, compare, newBase, oldBase };
});

const changed = (patch: string) => patch.split("\n").filter((line) => /^[+-](?![+-])/.test(line));

layer(NodeServices.layer)("Interdiffs", (it) => {
	it.effect("shows nothing for a plain rebase", () =>
		Effect.gen(function* () {
			const { commitOn, compare, newBase, oldBase } = yield* setup;
			const change = { "a.txt": numbered({ 5: "mine" }) };
			const diff = yield* compare(commitOn(oldBase, change), commitOn(newBase, change), [newBase]);

			expect(diff).toMatchObject({ rebased: true, patch: "", conflicts: [] });
		}),
	);

	it.effect("shows only the pull request's change when it was also rebased", () =>
		Effect.gen(function* () {
			const { commitOn, compare, newBase, oldBase } = yield* setup;
			const diff = yield* compare(
				commitOn(oldBase, { "a.txt": numbered({ 5: "first try" }) }),
				commitOn(newBase, { "a.txt": numbered({ 5: "second try" }) }),
				[newBase],
			);

			expect(changed(diff.patch)).toStrictEqual(["-first try", "+second try"]);
		}),
	);

	it.effect("leaves out a stacked base branch that was itself force-pushed", () =>
		Effect.gen(function* () {
			const { commitOn, compare, oldBase } = yield* setup;
			const lowerBefore = commitOn(oldBase, { "a.txt": numbered({ 5: "lower" }) });
			const before = commitOn(lowerBefore, { "c.txt": "mine\n" });
			const lowerAfter = commitOn(oldBase, { "a.txt": numbered({ 5: "lower, amended" }) });
			const after = commitOn(lowerAfter, { "c.txt": "mine\n" });

			expect(yield* compare(before, after, [lowerAfter, lowerBefore])).toMatchObject({
				rebased: true,
				patch: "",
				conflicts: [],
			});
		}),
	);

	it.effect("names files where the old version conflicts with the new base", () =>
		Effect.gen(function* () {
			const { commitOn, compare, newBase, oldBase } = yield* setup;
			const diff = yield* compare(
				commitOn(oldBase, { "b.txt": "mine\n" }),
				commitOn(newBase, { "b.txt": "resolved\n" }),
				[newBase],
			);

			expect(diff.conflicts).toStrictEqual(["b.txt"]);
			expect(diff.patch).toContain("+resolved");
		}),
	);
});
