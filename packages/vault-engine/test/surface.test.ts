import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";

import { loopbackOnly, refresh, vaultApi } from "../src/api.ts";
import { loadAuthentication, parseGrants } from "../src/auth.ts";
import { Vault } from "../src/engine.ts";
import { VaultPrincipal } from "../src/principal.ts";
import { Cite, remember } from "../src/research.ts";
import { readText, seeded, state, stored, tempDir, test, vaultAt, writeText } from "./tools.ts";

const token = `ghp_${"a1B2".repeat(9)}`;
const shared = randomBytes(32).toString("base64url");
const personal = randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const service = vaultApi(
	parseGrants(
		JSON.stringify([
			{ agent: "alpha", sha256: digest(shared) },
			{ agent: "beta", sha256: digest(personal), tiers: ["shared", "personal"] },
		]),
	),
);

const mcp = (
	id: number,
	method: string,
	params: Record<string, unknown> = {},
	extra: Record<string, string> = {},
) =>
	new Request("http://127.0.0.1:7411/mcp", {
		method: "POST",
		headers: {
			authorization: `Bearer ${shared}`,
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": "2026-07-28",
			host: "127.0.0.1:7411",
			...extra,
			"mcp-method": method,
			...(typeof params["name"] === "string" ? { "mcp-name": params["name"] } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "vault-test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});

interface ToolResult {
	readonly result: {
		readonly tools?: readonly { readonly name: string }[];
		readonly isError?: boolean;
		readonly structuredContent?: Record<string, unknown>;
	};
}

describe("MCP", () => {
	test("serves the agent operations over Streamable HTTP and refuses a secret-bearing write", () =>
		Effect.gen(function* () {
			const services = Layer.mergeAll(Layer.succeed(Vault, yield* Vault), Cite.layer([])).pipe(
				Layer.provideMerge(NodeServices.layer),
			);
			const { handler, dispose } = HttpRouter.toWebHandler(Layer.mergeAll(service, services), {
				disableLogger: true,
			});
			const send = (request: Request) =>
				Effect.promise(async () => (await (await handler(request)).json()) as ToolResult);

			yield* seeded;

			const listed = yield* send(mcp(1, "tools/list"));

			expect(listed.result.tools?.map((tool) => tool.name).toSorted()).toEqual([
				"claim_retract",
				"recall",
				"remember",
				"research_check",
				"research_run",
				"source_add",
				"source_retire",
			]);

			const saved = yield* send(
				mcp(2, "tools/call", {
					name: "remember",
					arguments: { text: "A hunch about notes.", topic: "Note granularity" },
				}),
			);
			const found = yield* send(
				mcp(3, "tools/call", { name: "recall", arguments: { query: "hunch" } }),
			);
			const refused = yield* send(
				mcp(4, "tools/call", {
					name: "remember",
					arguments: { text: `push with ${token}`, topic: "Note granularity" },
				}),
			);

			expect(saved.result.isError).toBe(false);
			expect(saved.result.structuredContent).toMatchObject({ agent: "alpha", owner: "alpha" });

			expect(found.result.structuredContent?.["text"]).toMatch(
				new RegExp(
					String.raw`^\[${String(saved.result.structuredContent?.["id"])}\] Note granularity > Notes: A hunch about notes\.`,
				),
			);

			expect(refused.result).toMatchObject({
				isError: true,
				structuredContent: { error: { code: "operation_failed" } },
			});

			expect(JSON.stringify(refused)).toContain("github-pat");
			expect(JSON.stringify(refused)).not.toContain(token);
			expect(Object.keys((yield* state("shared")).claims)).toHaveLength(1);
			expect(yield* stored("shared")).not.toContain(token);

			yield* Effect.promise(dispose);
		}));
});

describe("MCP boundary", () => {
	test("only an absent grants file selects the fixed loopback writer, who can read but not edit a foreign claim", () =>
		Effect.gen(function* () {
			const vault = yield* Vault;
			const missing = path.join(vault.root, "missing-grants");

			for (const file of ["", missing]) {
				expect(yield* Effect.isFailure(loadAuthentication(file, vault.agent))).toBe(true);
			}

			for (const invalid of ["", "[]", "invalid"]) {
				yield* writeText(missing, invalid);
				expect(yield* Effect.isFailure(loadAuthentication(missing, vault.agent))).toBe(true);
			}

			const foreign = yield* remember("personal", {
				topic: "Fixture",
				text: "foreigncontrol",
			}).pipe(Effect.provideService(VaultPrincipal, { agent: "foreign", tiers: ["personal"] }));

			yield* refresh;
			const local = vaultApi(yield* loadAuthentication(undefined, vault.agent));
			const services = Layer.mergeAll(Layer.succeed(Vault, vault), Cite.layer([])).pipe(
				Layer.provideMerge(NodeServices.layer),
			);
			const { handler, dispose } = HttpRouter.toWebHandler(Layer.mergeAll(local, services), {
				disableLogger: true,
			});
			const call = (name: string, args: object) =>
				Effect.promise(async () => {
					const request = mcp(
						1,
						"tools/call",
						{ name, arguments: { ...args, agent: "foreign", owner: "foreign" } },
						{ "x-vault-agent": "foreign" },
					);

					request.headers.delete("authorization");

					return ((await (await handler(request)).json()) as ToolResult).result;
				});

			expect((yield* call("recall", { query: "foreigncontrol" })).structuredContent).toMatchObject({
				claims: [{ id: foreign.id, tier: "personal" }],
			});

			expect((yield* call("claim_retract", { id: foreign.id, reason: "Not mine" })).isError).toBe(
				true,
			);

			expect((yield* state("personal")).claims[foreign.id]).toEqual(foreign);

			const saved = yield* call("remember", {
				topic: "Local",
				text: "localcontrol",
				direct: { title: "Legacy", quote: "Previously quoted" },
			});

			expect(saved.structuredContent).toMatchObject({ owner: vault.agent, agent: vault.agent });
			const legacy = yield* state("shared");
			const [topic] = Object.values(legacy.topics);
			const [source] = Object.values(legacy.sources);

			if (!topic || !source) {
				throw new Error("Missing legacy fixture");
			}

			for (const rel of [`topics/${topic.id}`, `sources/${source.id}`]) {
				const file = path.join(vault.repo, "shared", `${rel}.md`);

				yield* writeText(file, (yield* readText(file)).replace(/^owner: .*\n/m, ""));
			}

			execFileSync("git", [
				"-C",
				vault.repo,
				"-c",
				"user.name=fixture",
				"-c",
				"user.email=fixture@example.org",
				"commit",
				"-qam",
				"Legacy records",
			]);

			const updated = yield* call("research_run", {
				question: "What changed?",
				summary: "New evidence",
				topics: [{ title: topic.title, summary: "Updated summary" }],
				passages: [{ key: "new", source: source.id, text: "New quotation" }],
				claims: [],
				answer: [saved.structuredContent?.["id"]],
			});

			expect(updated.isError).toBe(false);
			const adopted = yield* state("shared");

			expect(adopted.topics[topic.id]?.owner).toBe(vault.agent);
			expect(adopted.sources[source.id]?.owner).toBe(vault.agent);

			yield* Effect.promise(dispose);
		}));

	it("rejects ambiguous credentials, misspelled grants and invalid tiers without echoing configuration", () => {
		const grant = { agent: "alpha", sha256: digest(shared) };

		for (const entries of [
			[],
			[grant, { ...grant, agent: "beta" }],
			[grant, { ...grant, sha256: digest(personal) }],
			[{ ...grant, tier: ["personal"] }],
			[{ ...grant, tiers: ["unknown"] }],
			[{ ...grant, sha256: shared }],
		]) {
			expect(() => parseGrants(JSON.stringify(entries))).toThrow(/^Invalid vault agent grants$/);
		}

		const none = parseGrants(JSON.stringify([{ ...grant, tiers: [] }]));

		expect(none(`Bearer ${shared}`)?.tiers).toEqual([]);
	});

	test("serves only loopback hosts and refuses any Origin", () =>
		Effect.gen(function* () {
			const services = Layer.mergeAll(Layer.succeed(Vault, yield* Vault), Cite.layer([])).pipe(
				Layer.provideMerge(NodeServices.layer),
			);
			const { handler, dispose } = HttpRouter.toWebHandler(Layer.mergeAll(service, services), {
				disableLogger: true,
				middleware: loopbackOnly,
			});
			const status = (request: Request) =>
				Effect.promise(async () => (await handler(request)).status);

			yield* seeded;

			expect(yield* status(mcp(1, "tools/list"))).toBe(200);
			expect(yield* status(mcp(2, "tools/list", {}, { origin: "https://evil.example" }))).toBe(403);
			expect(yield* status(mcp(3, "tools/list", {}, { host: "rebound.example:7411" }))).toBe(403);
			const write = { name: "remember", arguments: { text: "Anonymous", topic: "Boundary" } };
			const anonymous = mcp(4, "tools/call", write, { "x-vault-agent": "beta" });

			anonymous.headers.delete("authorization");
			expect(yield* status(anonymous)).toBe(401);

			expect(
				yield* status(mcp(5, "tools/call", write, { authorization: `Bearer ${personal}x` })),
			).toBe(401);

			expect(yield* status(mcp(6, "tools/call", write, { "mcp-session-id": "old-session" }))).toBe(
				400,
			);

			expect(Object.keys((yield* state("shared")).claims)).toHaveLength(0);

			yield* Effect.promise(dispose);
		}));

	test("binds each call to its bearer and prevents reads through research and write responses", () =>
		Effect.gen(function* () {
			const services = Layer.mergeAll(Layer.succeed(Vault, yield* Vault), Cite.layer([])).pipe(
				Layer.provideMerge(NodeServices.layer),
			);
			const { handler, dispose } = HttpRouter.toWebHandler(Layer.mergeAll(service, services), {
				disableLogger: true,
			});
			const call = (bearer: string, name: string, args: object) =>
				Effect.promise(async () => {
					const response = await handler(
						mcp(
							1,
							"tools/call",
							{ name, arguments: args },
							{ authorization: `Bearer ${bearer}`, "x-vault-agent": "beta" },
						),
					);

					expect(response.status).toBe(200);

					return ((await response.json()) as ToolResult).result;
				});
			const marker = "quasarpine";
			const visible = yield* call(shared, "remember", {
				text: "publiccontrol",
				topic: "Public",
				direct: { title: "Shared source", quote: "publiccontrol" },
			});

			expect(visible.structuredContent).toMatchObject({ owner: "alpha" });
			const publicId = String(visible.structuredContent?.["id"]);
			const [publicSource] = Object.keys((yield* state("shared")).sources);
			const peerRun = {
				question: "What did the source say?",
				summary: "Reused existing evidence",
				topics: [{ title: "Public", summary: "Public" }],
				passages: [{ key: "quote", source: publicSource, text: "publiccontrol" }],
				claims: [],
				answer: [publicId],
			};

			expect((yield* call(personal, "research_run", peerRun)).isError).toBe(false);
			const repo = (yield* Vault).repo;
			const head = () =>
				execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" });
			const beforeRefusal = head();

			for (const change of [
				{ topics: [{ title: "Public", summary: "Changed" }] },
				{ passages: [{ key: "quote", source: publicSource, text: "New quotation" }] },
			]) {
				expect((yield* call(personal, "research_run", { ...peerRun, ...change })).isError).toBe(
					true,
				);

				expect(head()).toBe(beforeRefusal);
			}

			const before = yield* call(shared, "recall", { query: "publiccontrol", passages: true });
			const saved = yield* call(personal, "remember", {
				tier: "personal",
				text: `${marker} publiccontrol`,
				topic: "Private",
				direct: { title: "Private source", quote: marker },
			});

			expect(saved.isError).toBe(false);
			expect(saved.structuredContent).toMatchObject({ agent: "beta", owner: "beta" });

			expect(yield* call(shared, "recall", { query: "publiccontrol", passages: true })).toEqual(
				before,
			);

			expect(
				(yield* call(personal, "claim_retract", { id: publicId, reason: "Not my claim" })).isError,
			).toBe(true);

			const id = String(saved.structuredContent?.["id"]);
			const [source] = Object.keys((yield* state("personal")).sources);

			expect(source).toBeTruthy();

			for (const name of ["recall", "research_check"]) {
				const args =
					name === "recall"
						? { query: marker, tiers: ["shared", "personal", "agent"], passages: true }
						: { question: marker };
				const [denied, allowed] = yield* Effect.all(
					[call(shared, name, args), call(personal, name, args)],
					{ concurrency: 2 },
				);

				expect(denied.structuredContent).toMatchObject({ claims: [], passages: [] });
				expect(JSON.stringify(denied)).not.toContain(marker);
				expect(JSON.stringify(allowed.structuredContent)).toContain(marker);
			}

			for (const [name, args] of [
				["remember", { tier: "personal", text: "Unauthorized", topic: "Private" }],
				["remember", { text: "Unauthorized", topic: "Public", source }],
				["claim_retract", { id, reason: "Unauthorized" }],
				["source_add", { ref: source }],
				["source_retire", { id: source, reason: "Unauthorized" }],
				[
					"research_run",
					{
						question: "Lookup",
						summary: "Unauthorized",
						topics: [{ title: "Public", summary: "Test" }],
						claims: [],
						reused: [id],
						answer: [id],
					},
				],
			] as const) {
				const refused = yield* call(shared, name, args);

				expect(refused.isError).toBe(true);
				expect(JSON.stringify(refused)).not.toContain(marker);
			}

			expect((yield* state("personal")).claims[id]?.status).toBe("active");
			expect(Object.keys((yield* state("shared")).claims)).toEqual([publicId]);

			const dependent = yield* call(personal, "remember", {
				tier: "personal",
				topic: "Private",
				text: "Dependent",
				source: publicSource,
			});

			expect(dependent.isError).toBe(false);

			const retirement = yield* call(shared, "source_retire", {
				id: publicSource,
				reason: "Revised",
			});

			expect(retirement.structuredContent).toEqual({ flagged: [publicId] });
			const dependentId = String(dependent.structuredContent?.["id"]);

			expect((yield* state("personal")).claims[dependentId]).not.toHaveProperty("stale");

			expect(
				(yield* call(personal, "recall", { query: "Dependent" })).structuredContent,
			).toMatchObject({ claims: [{ id: dependentId, freshness: "flagged" }] });

			expect(yield* readText((yield* Vault).root, "log", "recall.jsonl")).toContain(
				'"agent":"alpha"',
			);

			yield* Effect.promise(dispose);
		}));
});

describe("refresh", () => {
	test("keeps the saved claim when the index cannot be refreshed", () =>
		Effect.gen(function* () {
			const blocked = path.join(yield* tempDir, "file");

			yield* writeText(blocked, "not a directory");

			const vault = yield* vaultAt();

			yield* Effect.gen(function* () {
				yield* seeded;
				const claim = yield* remember("shared", { text: "Saved once.", topic: "Note granularity" });

				yield* refresh;
				expect(Object.keys((yield* state("shared")).claims)).toEqual([claim.id]);
			}).pipe(Effect.provideService(Vault, { ...vault, root: blocked }));
		}));
});

describe("CLI", () => {
	const cli = (root: string, ...args: string[]) =>
		spawnSync(
			process.execPath,
			["--no-warnings", path.join(import.meta.dirname, "../src/cli.ts"), ...args],
			{
				encoding: "utf8",
				env: {
					...process.env,
					VAULT_ROOT: root,
					VAULT_AGENT: "cli-test",
					VAULT_CITE: "",
				},
			},
		);

	test(
		"writes, recalls and refuses through the same operations",
		() =>
			Effect.gen(function* () {
				const root = yield* tempDir;
				const saved = cli(
					root,
					"remember",
					"--topic",
					"Note granularity",
					"A",
					"hunch",
					"about",
					"notes.",
				);

				expect(saved.status).toBe(0);

				expect(JSON.parse(saved.stdout)).toMatchObject({
					text: "A hunch about notes.",
					agent: "cli-test",
				});

				expect(cli(root, "recall", "hunch").stdout).toMatch(
					/^\[c-[a-z0-9]{8}\] Note granularity > Notes: A hunch about notes\./,
				);

				const { id } = JSON.parse(saved.stdout) as { id: string };

				expect(yield* readText(root, "notes", "shared", "claims", `${id}.md`)).toContain(
					"\n---\nA hunch about notes.\n",
				);

				const refused = cli(root, "remember", "--topic", "Note granularity", `token ${token}`);

				expect(refused.status).toBe(1);
				expect(refused.stderr).toMatch(/Secret scan rejected the write to .*: github-pat/);
				expect(refused.stderr).not.toContain(token);
			}),
		60_000,
	);
});
