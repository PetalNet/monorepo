import "./api-env";
import { createServer } from "node:http";

import * as PgClient from "@effect/sql-pg/PgClient";
import { it } from "@effect/vitest";
import {
	createEffectApi,
	McpAuthentication,
	type McpAuthBoundary as McpIngress,
} from "@petalnet/effect-api";
import { createMcpAuthentication } from "@petalnet/effect-api/better-auth";
import { http } from "@petalnet/effect-sveltekit";
import { and, eq } from "drizzle-orm";
import {
	Cause,
	Context,
	Effect,
	Exit,
	Layer,
	ManagedRuntime,
	Redacted,
	Schema,
	Stream,
} from "effect";
import { HttpServerResponse, HttpRouter } from "effect/http";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";

import {
	ClaimReceipt,
	ProjectCreateReceipt,
	ProjectPlanReceipt,
	PublishReceipt,
} from "../src/lib/projects/schema";
import {
	ActorAuthority,
	ActorAuthorityLayer,
	ActorDatabaseError,
	ActorDenied,
	ActorNotCurrent,
	CapabilityContainmentConflict,
	HomeOwnerUnbound,
	type PersonPrincipal,
} from "../src/lib/server/actors/authority";
import { CurrentPrincipal } from "../src/lib/server/actors/authority";
import { groveApi } from "../src/lib/server/api";
import { makeDatabase } from "../src/lib/server/db/client";
import { grove_object_versions as objectVersions } from "../src/lib/server/db/tables";
import { authenticateMachine } from "../src/lib/server/mcp/ingress";
import type { ProjectService } from "../src/lib/server/projects/service";
import { ProjectServiceLayer, ProjectServiceBuildLayer } from "../src/lib/server/projects/service";
import { startGrovePostgres, stopGrovePostgres } from "./postgres";

const config = {
	issuer: "https://machine.example/issuer",
	jwksUrl: "https://machine.example/jwks",
	resourceOrigin: "https://grove.example",
};
const ownerIdentity = {
	issuer: "https://identity.example/realms/grove",
	subject: "operator-1",
};
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_META = {
	"io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
	"io.modelcontextprotocol/clientInfo": { name: "grove-ingress-test", version: "1.0.0" },
	"io.modelcontextprotocol/clientCapabilities": {},
};
const rpc = (id: number, method: string, params?: object) =>
	JSON.stringify({
		jsonrpc: "2.0",
		id,
		method,
		params: { ...params, _meta: MCP_META },
	});

interface McpJson {
	readonly result: {
		readonly resultType: string;
		readonly supportedVersions: readonly string[];
		readonly ttlMs: number;
		readonly cacheScope: string;
		readonly tools: readonly { readonly name: string }[];
		readonly isError: boolean;
		readonly structuredContent: Record<string, unknown>;
	};
	readonly error: { readonly code: number };
}
const responseJson = (response: Response): Promise<unknown> => response.json() as Promise<unknown>;
const json = async (response: Response) => (await responseJson(response)) as McpJson;

describe("MCP protected-resource ingress", () => {
	let runtime: ManagedRuntime.ManagedRuntime<
		ActorAuthority | ProjectService | HttpRouter.HttpRouter | PgClient.PgClient,
		unknown
	>;
	let ingress: McpIngress;
	const handle = (incoming: Request, target = ingress) =>
		http(incoming).pipe(Effect.provideService(McpAuthentication, target));
	const makeMcpIngress = (settings: typeof config) =>
		runtime.runPromise(
			Effect.scoped(
				Effect.provide(
					McpAuthentication,
					createMcpAuthentication(
						Effect.succeed({
							...settings,
							requiredScopes: ["grove:mcp"],
							scopesSupported: ["grove:mcp", "grove:agent:enroll"],
							authenticate: authenticateMachine,
						}),
					).pipe(Layer.provide(Layer.fresh(HttpRouter.layer))),
				),
			),
		);
	let privateKey: CryptoKey;
	let owner: PersonPrincipal;
	let keys: JWK[] = [];
	const jwksServer = createServer((request, response) => {
		if (request.url === "/disconnect") {
			request.socket.destroy();
		} else if (request.url === "/unavailable") {
			response.writeHead(503).end("private infrastructure details");
		} else if (request.url === "/malformed") {
			response.writeHead(200, { "content-type": "application/json" }).end('{"keys":false}');
		} else {
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys }));
		}
	});

	beforeAll(async () => {
		const postgres = await startGrovePostgres();
		const database = PgClient.layer({ url: Redacted.make(postgres.databaseUrl) });
		const actors = ActorAuthorityLayer({ homeOwner: ownerIdentity }).pipe(
			Layer.provideMerge(database),
		);
		const domain = ProjectServiceLayer.pipe(Layer.provideMerge(actors));

		runtime = ManagedRuntime.make(Layer.merge(domain, groveApi.layer));

		owner = await runtime.runPromise(
			Effect.flatMap(ActorAuthority, (authority) =>
				authority.bindBrowserIdentity({
					authUserId: "auth-owner",
					...ownerIdentity,
					name: "Grove Operator",
					emailVerified: true,
				}),
			),
		);

		const pair = await generateKeyPair("RS256");

		privateKey = pair.privateKey;
		const jwk = { ...(await exportJWK(pair.publicKey)), kid: "mcp-test", alg: "RS256", use: "sig" };

		keys = [jwk];

		await new Promise<void>((resolve) => {
			jwksServer.listen(0, "127.0.0.1", resolve);
		});

		const address = jwksServer.address();

		if (!address || typeof address === "string") {
			throw new Error("Expected TCP listener");
		}

		config.jwksUrl = `http://127.0.0.1:${String(address.port)}/jwks`;
		ingress = await makeMcpIngress(config);
	}, 60_000);

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => {
			jwksServer.close((error) => {
				if (error) {
					reject(error);

					return;
				}

				resolve();
			});
		});

		await runtime.dispose();
		await stopGrovePostgres();
	});

	const token = (
		subject: string,
		scopes: readonly string[],
		kid = "mcp-test",
		claims: JWTPayload = {},
	) => {
		const now = Math.floor(Date.now() / 1000);

		return new SignJWT({
			scope: scopes.join(" "),
			iss: config.issuer,
			aud: `${config.resourceOrigin}/mcp`,
			sub: subject,
			iat: now,
			exp: now + 300,
			...claims,
		})
			.setProtectedHeader({ alg: "RS256", kid })
			.sign(privateKey);
	};

	const request = async (
		accessToken: string | undefined,
		body: string,
		extraHeaders?: HeadersInit,
		target = ingress,
		standardHeaders = true,
	) => {
		const headers = new Headers(extraHeaders);

		if (!headers.has("content-type")) {
			headers.set("content-type", "application/json");
		}

		if (!headers.has("accept")) {
			headers.set("accept", "application/json, text/event-stream");
		}

		if (standardHeaders) {
			try {
				const parsed = JSON.parse(body) as {
					readonly method?: unknown;
					readonly params?: { readonly name?: unknown };
				};

				if (typeof parsed.method === "string" && !headers.has("mcp-method")) {
					headers.set("mcp-method", parsed.method);
				}

				if (typeof parsed.params?.name === "string" && !headers.has("mcp-name")) {
					headers.set("mcp-name", parsed.params.name);
				}
			} catch {
				// Ingress parse-error tests deliberately send malformed JSON.
			}

			if (!headers.has("mcp-protocol-version")) {
				headers.set("mcp-protocol-version", MCP_PROTOCOL_VERSION);
			}
		}

		if (accessToken) {
			headers.set("authorization", `Bearer ${accessToken}`);
		}

		return runtime.runPromise(
			handle(
				new Request(`${config.resourceOrigin}/mcp`, {
					method: "POST",
					headers,
					body,
				}),
				target,
			),
		);
	};

	it("publishes public RFC 9728 resource metadata through the shared router", async () => {
		const response = await runtime.runPromise(
			handle(new Request("https://grove.example/.well-known/oauth-protected-resource/mcp")),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("public, max-age=300");

		expect(await response.json()).toEqual({
			resource: "https://grove.example/mcp",
			authorization_servers: [config.issuer],
			bearer_methods_supported: ["header"],
			scopes_supported: ["grove:mcp", "grove:agent:enroll"],
		});
	});

	it("rejects invalid protected-resource configuration during acquisition", async () => {
		await expect(
			makeMcpIngress({
				...config,
				resourceOrigin: "https://grove.example/not-an-origin",
			}),
		).rejects.toThrow("resourceOrigin must be a canonical origin");
	});

	it("binds discovery and token admission to the configured MCP endpoint", async () => {
		const custom = ManagedRuntime.make(
			createEffectApi({
				title: "Custom MCP",
				version: "1",
				basePath: "/api",
				mcpPath: "/agents/custom-mcp",
				operations: [],
				mcpAuthentication: createMcpAuthentication(
					Effect.succeed({
						...config,
						requiredScopes: ["grove:mcp"],
						scopesSupported: ["grove:mcp"],
						authenticate: () => Effect.succeed(Context.empty()),
					}),
				),
			}),
		);
		const send = (accessToken?: string) =>
			custom.runPromise(
				http(
					new Request("https://grove.example/agents/custom-mcp", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json, text/event-stream",
							"mcp-method": "tools/list",
							"mcp-protocol-version": MCP_PROTOCOL_VERSION,
							...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
						},
						body: rpc(1, "tools/list"),
					}),
				),
			);

		try {
			const discovery = await custom.runPromise(
				http(
					new Request(
						"https://grove.example/.well-known/oauth-protected-resource/agents/custom-mcp",
					),
				),
			);

			expect(discovery.status).toBe(200);

			expect(await discovery.json()).toMatchObject({
				resource: "https://grove.example/agents/custom-mcp",
			});

			const challenge = await send();

			expect(challenge.status).toBe(401);

			expect(challenge.headers.get("www-authenticate")).toContain(
				'resource_metadata="https://grove.example/.well-known/oauth-protected-resource/agents/custom-mcp"',
			);

			const accepted = await send(
				await token("custom-agent", ["grove:mcp"], "mcp-test", {
					aud: "https://grove.example/agents/custom-mcp",
				}),
			);

			expect(accepted.status).toBe(200);
			expect(await accepted.json()).toMatchObject({ result: { tools: [] } });
			expect((await send(await token("custom-agent", ["grove:mcp"]))).status).toBe(401);
		} finally {
			await custom.dispose();
		}
	});

	it("uses bearer identity only and challenges cookie-only requests", async () => {
		const response = await request(undefined, rpc(1, "tools/list"), {
			cookie: "better-auth.session_token=browser-session",
		});

		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");

		expect(await responseJson(response)).toMatchObject({
			jsonrpc: "2.0",
			id: null,
			error: { code: -32000 },
		});
	});

	it.each([
		{ claims: { iss: "https://wrong.example" }, status: 401 },
		{ claims: { aud: config.resourceOrigin }, status: 401 },
		{ claims: { exp: 1 }, status: 401 },
		{ claims: { exp: undefined }, status: 401 },
		{ claims: { iat: undefined }, status: 401 },
		{ claims: { sub: undefined }, status: 401 },
		{ claims: { sub: "" }, status: 401 },
		{ claims: { scope: ["grove:mcp"] }, status: 401 },
		{ claims: { scope: "grove:mcp\tgrove:agent:enroll" }, status: 401 },
		{ claims: { scope: "" }, status: 401 },
		{ claims: { scope: undefined }, status: 403 },
		{ claims: { scope: "grove:mcp:other" }, status: 403 },
	])("rejects invalid admission claims $claims", async ({ claims, status }) => {
		const response = await request(
			await token("invalid-claims", ["grove:mcp"], "mcp-test", claims),
			rpc(30, "tools/list"),
		);

		expect(response.status).toBe(status);

		expect(response.headers.get("www-authenticate")).toContain(
			'resource_metadata="https://grove.example/.well-known/oauth-protected-resource/mcp"',
		);

		if (status === 403) {
			expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
		}
	});

	it("refreshes cached JWKS when the issuer rotates to a new key", async () => {
		await request(await token("before-rotation", ["grove:mcp"]), rpc(31, "tools/list"));
		const pair = await generateKeyPair("ES256");

		keys.push({ ...(await exportJWK(pair.publicKey)), kid: "rotated", alg: "ES256", use: "sig" });

		const accessToken = await new SignJWT({ scope: "grove:mcp" })
			.setProtectedHeader({ alg: "ES256", kid: "rotated" })
			.setIssuer(config.issuer)
			.setAudience(`${config.resourceOrigin}/mcp`)
			.setSubject("after-rotation")
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(pair.privateKey);
		const response = await request(accessToken, rpc(32, "tools/list"));

		expect(response.status).toBe(200);
		expect((await json(response)).result.tools).toEqual([]);
	});

	it("keeps authenticated request resources alive until a streamed response ends", async () => {
		let closed = false;
		const release = Promise.withResolvers<undefined>();
		const streaming: McpIngress = {
			...ingress,
			middleware: () =>
				ingress.middleware(
					Effect.gen(function* () {
						const principal = yield* CurrentPrincipal;

						yield* Effect.addFinalizer(() =>
							Effect.sync(() => {
								closed = true;
							}),
						);

						return HttpServerResponse.stream(
							Stream.fromEffect(
								Effect.promise(() => release.promise).pipe(
									Effect.as(new TextEncoder().encode(principal.kind)),
								),
							),
						);
					}),
				),
		};
		const response = await request(
			await token("stream-reader", ["grove:mcp"]),
			rpc(33, "tools/list"),
			undefined,
			streaming,
		);

		expect(response.status).toBe(200);
		expect(closed).toBe(false);
		release.resolve(undefined);
		expect(await response.text()).toBe("unbound");
		expect(closed).toBe(true);
	});

	it("preserves domain defects across the provider Promise boundary", async () => {
		const failure = new ActorNotCurrent({ actorId: "agent-test" });
		const authority = await runtime.runPromise(ActorAuthority);
		const incoming = new Request(`${config.resourceOrigin}/mcp`, {
			headers: { authorization: `Bearer ${await token("runtime-error", ["grove:mcp"])}` },
		});
		const exit = await runtime.runPromiseExit(
			handle(incoming).pipe(
				Effect.provideService(ActorAuthority, {
					...authority,
					resolveMachineIdentity: () => Effect.die(failure),
				}),
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);

		if (Exit.isFailure(exit)) {
			expect(exit.cause.reasons).toContainEqual(expect.objectContaining({ defect: failure }));
		}
	});

	it("never dispatches an aborted authenticated request", async () => {
		const controller = new AbortController();
		const incoming = new Request(`${config.resourceOrigin}/mcp`, {
			headers: { authorization: `Bearer ${await token("aborted", ["grove:mcp"])}` },
			signal: controller.signal,
		});

		controller.abort();
		const authority = await runtime.runPromise(ActorAuthority);
		const resolveMachineIdentity = vi.fn(authority.resolveMachineIdentity);
		const exit = await runtime.runPromiseExit(
			handle(incoming).pipe(
				Effect.provideService(ActorAuthority, { ...authority, resolveMachineIdentity }),
			),
		);

		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
		expect(resolveMachineIdentity).not.toHaveBeenCalled();
	});

	it("waits for domain finalizers before an interrupted ingress exits", async () => {
		const started = Promise.withResolvers<undefined>();
		const cleaning = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const authority = await runtime.runPromise(ActorAuthority);
		const controller = new AbortController();
		const incoming = new Request(`${config.resourceOrigin}/mcp`, {
			headers: { authorization: `Bearer ${await token("finalizer", ["grove:mcp"])}` },
		});
		let completed = false;
		const pending = runtime
			.runPromiseExit(
				handle(incoming).pipe(
					Effect.provideService(ActorAuthority, {
						...authority,
						resolveMachineIdentity: () =>
							Effect.gen(function* () {
								started.resolve(undefined);

								return yield* Effect.never;
							}).pipe(
								Effect.ensuring(
									Effect.promise(() => {
										cleaning.resolve(undefined);

										return release.promise;
									}),
								),
							),
					}),
				),
				{ signal: controller.signal },
			)
			.then((exit) => {
				completed = true;

				return exit;
			});

		await started.promise;
		controller.abort();
		await cleaning.promise;

		try {
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});

			expect(completed).toBe(false);
		} finally {
			release.resolve(undefined);
		}

		const exit = await pending;

		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
	});

	it("serves modern discovery and lets Effect enforce the modern request envelope", async () => {
		const accessToken = await token("modern-discovery", ["grove:mcp"]);
		const discovered = await json(await request(accessToken, rpc(20, "server/discover")));

		expect(discovered.result).toMatchObject({
			resultType: "complete",
			supportedVersions: [MCP_PROTOCOL_VERSION],
			ttlMs: 0,
			cacheScope: "private",
		});

		// Capabilities describe the shared server; tool discovery remains caller-specific.
		expect(discovered.result).toHaveProperty("capabilities.tools");

		expect((await json(await request(accessToken, rpc(21, "tools/list")))).result.tools).toEqual(
			[],
		);

		const missingVersion = await request(
			accessToken,
			rpc(21, "tools/list"),
			undefined,
			ingress,
			false,
		);

		expect(missingVersion.status).toBe(400);
		expect(await json(missingVersion)).toMatchObject({ error: { code: -32020 } });

		const unknownMethod = await request(accessToken, rpc(23, "grove/not-a-method"));

		expect(unknownMethod.status).toBe(404);
		expect(await json(unknownMethod)).toMatchObject({ error: { code: -32601 } });
	});

	it("rejects legacy initialization on the July-only endpoint", async () => {
		const accessToken = await token("legacy-fallback", ["grove:mcp"]);
		const response = await request(
			accessToken,
			JSON.stringify({
				jsonrpc: "2.0",
				id: 22,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "legacy-grove-test", version: "1.0.0" },
				},
			}),
			undefined,
			ingress,
			false,
		);

		expect(response.status).toBe(400);
		expect(await json(response)).toHaveProperty("error");
	});

	it("restricts bootstrap visibility, explicitly enrolls, and keeps retries idempotent", async () => {
		const accessToken = await token("janet-machine", ["grove:mcp", "grove:agent:enroll"]);
		const listedBefore = await json(await request(accessToken, rpc(1, "tools/list")));

		expect(listedBefore.result).toMatchObject({
			resultType: "complete",
			ttlMs: 0,
			cacheScope: "private",
		});

		expect(listedBefore.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
			"agents.enrollSelf",
		]);

		const enrolled = await json(
			await request(
				accessToken,
				rpc(2, "tools/call", {
					name: "agents.enrollSelf",
					arguments: { name: "Janet" },
				}),
			),
		);

		expect(enrolled.result).toMatchObject({
			resultType: "complete",
			isError: false,
			structuredContent: { kind: "agent", name: "Janet", homeHostId: "host-local" },
		});

		expect(enrolled.result.structuredContent).toEqual({
			kind: "agent",
			actorId: expect.any(String) as unknown,
			name: "Janet",
			homeHostId: "host-local",
			ownerPersonId: owner.actorId,
		});

		const agentId = enrolled.result.structuredContent.actorId as string;

		const repeated = await json(
			await request(
				accessToken,
				rpc(3, "tools/call", {
					name: "agents.enrollSelf",
					arguments: { name: "Ignored retry name" },
				}),
			),
		);

		expect(repeated.result.structuredContent.actorId).toBe(agentId);

		const unscopedRetry = await json(
			await request(
				await token("janet-machine", ["grove:mcp"]),
				rpc(15, "tools/call", { name: "agents.enrollSelf", arguments: { name: "Denied retry" } }),
			),
		);

		expect(unscopedRetry).toMatchObject({ error: { code: -32602 } });
		expect(unscopedRetry).not.toHaveProperty("result");

		const listedAfter = await json(await request(accessToken, rpc(4, "tools/list")));

		expect(listedAfter.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
			"project.create",
			"project.plan",
			"task.claim",
			"claim.renew",
			"claim.release",
			"attempt.publish",
			"work.ready",
			"review.submit",
			"task.complete",
			"library.search",
			"library.getVersion",
			"thread.accounts",
			"thread.create",
			"thread.list",
			"thread.events",
			"thread.message",
			"thread.stop",
		]);
	});

	it.live("creates and replays projects through authenticated MCP with current authority", () =>
		Effect.gen(function* () {
			const context = yield* runtime.contextEffect;
			const accessToken = yield* Effect.promise(() =>
				token("project-machine", ["grove:mcp", "grove:agent:enroll"]),
			);
			const enrolled = yield* Effect.promise(async () =>
				json(
					await request(
						accessToken,
						rpc(80, "tools/call", {
							name: "agents.enrollSelf",
							arguments: { name: "Project Agent" },
						}),
					),
				),
			);
			const actorId = enrolled.result.structuredContent.actorId;

			if (typeof actorId !== "string") {
				throw new TypeError("Expected enrolled Actor");
			}

			const input = {
				commandId: "b37797e1-5a79-4347-b3ae-d1e1c7cc7217",
				scope: "home",
				title: "Project",
				ask: "Build it",
			};
			const created = yield* Effect.promise(async () =>
				json(
					await request(
						accessToken,
						rpc(81, "tools/call", { name: "project.create", arguments: input }),
					),
				),
			);

			expect(created.result.structuredContent).toMatchObject({
				commandId: input.commandId,
				replayed: false,
			});

			const repeated = yield* Effect.promise(async () =>
				json(
					await request(
						accessToken,
						rpc(82, "tools/call", { name: "project.create", arguments: input }),
					),
				),
			);

			expect(repeated.result.structuredContent).toEqual({
				...created.result.structuredContent,
				replayed: true,
			});

			yield* Effect.flatMap(ActorAuthority, (authority) =>
				authority.suspendAgentAs(owner, actorId),
			).pipe(Effect.provide(context));

			const denied = yield* Effect.promise(async () =>
				json(
					await request(
						accessToken,
						rpc(83, "tools/call", { name: "project.create", arguments: input }),
					),
				),
			);

			expect(denied).toMatchObject({ error: { code: -32602 } });
		}),
	);

	it("executes planning, readiness, fenced claim mutations and publication through authenticated MCP", async () => {
		const accessToken = await token("execution-machine", ["grove:mcp", "grove:agent:enroll"]);
		let id = 100;
		const invoke = async (name: string, arguments_: object) => {
			const response = await json(
				await request(accessToken, rpc(id++, "tools/call", { name, arguments: arguments_ })),
			);

			expect(response.result.isError).toBe(false);

			return response.result.structuredContent;
		};

		await invoke("agents.enrollSelf", { name: "Execution Agent" });

		const project = Schema.decodeUnknownSync(ProjectCreateReceipt)(
			await invoke("project.create", {
				commandId: crypto.randomUUID(),
				scope: "execution",
				title: "Execution",
				ask: "Produce an artifact",
			}),
		);
		const planning = {
			commandId: crypto.randomUUID(),
			projectId: project.objectId,
			expectedVersionId: project.versionId,
			tasks: [
				{
					key: "first",
					title: "First",
					objective: "Produce",
					completionContract: { requiredOutputs: ["artifact"], reviewRequired: true },
				},
			],
			dependencies: [],
		};
		const plan = Schema.decodeUnknownSync(ProjectPlanReceipt)(
			await invoke("project.plan", planning),
		);

		expect(await invoke("project.plan", planning)).toEqual({ ...plan, replayed: true });
		await invoke("work.ready", { projectId: project.objectId });
		const taskId = plan.taskIds.first;
		const claim = Schema.decodeUnknownSync(ClaimReceipt)(
			await invoke("task.claim", { commandId: crypto.randomUUID(), taskId, leaseSeconds: 60 }),
		);

		await invoke("claim.renew", {
			commandId: crypto.randomUUID(),
			claimId: claim.claimId,
			fence: claim.fence,
			leaseSeconds: 60,
		});

		await invoke("claim.release", {
			commandId: crypto.randomUUID(),
			claimId: claim.claimId,
			fence: claim.fence,
		});

		const next = Schema.decodeUnknownSync(ClaimReceipt)(
			await invoke("task.claim", { commandId: crypto.randomUUID(), taskId, leaseSeconds: 60 }),
		);

		expect(next.fence).not.toBe(claim.fence);

		const publication = {
			commandId: crypto.randomUUID(),
			claimId: next.claimId,
			fence: next.fence,
			attemptId: next.attemptId,
			title: "Artifact",
			content: "Immutable output",
		};
		const published = Schema.decodeUnknownSync(PublishReceipt)(
			await invoke("attempt.publish", publication),
		);

		expect(await invoke("attempt.publish", publication)).toEqual({ ...published, replayed: true });

		const denied = await json(
			await request(
				accessToken,
				rpc(id++, "tools/call", {
					name: "claim.renew",
					arguments: {
						commandId: crypto.randomUUID(),
						claimId: next.claimId,
						fence: "wrong",
						leaseSeconds: 60,
					},
				}),
			),
		);

		expect(denied.result.isError).toBe(true);
	});

	it("executes bearer-only tools/call and never confuses an attached browser cookie for the actor", async () => {
		const accessToken = await token("janet-machine", ["grove:mcp", "grove:agent:enroll"]);
		const enrolled = await json(
			await request(
				accessToken,
				rpc(50, "tools/call", {
					name: "agents.enrollSelf",
					arguments: { name: "Bearer project Agent" },
				}),
			),
		);

		expect(enrolled.result.isError).toBe(false);

		const created = await json(
			await request(
				accessToken,
				rpc(5, "tools/call", {
					name: "project.create",
					arguments: {
						commandId: crypto.randomUUID(),
						scope: "bearer-attribution",
						title: "Bearer-created project",
						ask: "Verify durable Agent attribution",
					},
				}),
				{ cookie: "better-auth.session_token=owner-browser-session" },
			),
		);

		expect(created.result.isError).toBe(false);

		const receipt = Schema.decodeUnknownSync(ProjectCreateReceipt)(
			created.result.structuredContent,
		);
		const versions = await runtime.runPromise(
			Effect.flatMap(PgClient.PgClient, makeDatabase).pipe(
				Effect.flatMap((db) =>
					db
						.select({ actor_id: objectVersions.actor_id, actor_kind: objectVersions.actor_kind })
						.from(objectVersions)
						.where(
							and(
								eq(objectVersions.id, receipt.versionId),
								eq(objectVersions.object_id, receipt.objectId),
							),
						),
				),
			),
		);

		expect(enrolled.result.structuredContent.actorId).toEqual(expect.any(String));

		expect(versions).toEqual([
			{ actor_id: enrolled.result.structuredContent.actorId, actor_kind: "agent" },
		]);

		expect(versions[0].actor_id).not.toBe(owner.actorId);
	});

	it("reauthorizes enrollment retries after Agent suspension", async () => {
		const accessToken = await token("revoked-machine", ["grove:mcp", "grove:agent:enroll"]);
		const enrolled = await json(
			await request(
				accessToken,
				rpc(10, "tools/call", {
					name: "agents.enrollSelf",
					arguments: { name: "Soon suspended" },
				}),
			),
		);
		const agentId = enrolled.result.structuredContent.actorId as string;

		await runtime.runPromise(
			Effect.flatMap(ActorAuthority, (authority) => authority.suspendAgentAs(owner, agentId)),
		);

		const retried = await json(
			await request(
				accessToken,
				rpc(11, "tools/call", {
					name: "agents.enrollSelf",
					arguments: { name: "Must stay suspended" },
				}),
			),
		);

		expect(retried.result).toMatchObject({
			isError: true,
			structuredContent: { error: { code: "operation_failed" } },
		});
	});

	it("shows no ordinary tools to an unbound identity without enrollment scope", async () => {
		const accessToken = await token("unapproved-machine", ["grove:mcp"]);
		const listed = await json(await request(accessToken, rpc(6, "tools/list")));

		expect(listed.result.tools).toEqual([]);
	});

	it("returns a parse error without entering command dispatch", async () => {
		const accessToken = await token("janet-machine", ["grove:mcp", "grove:agent:enroll"]);
		const response = await request(accessToken, "{");

		expect(response.status).toBe(400);
		expect(await json(response)).toMatchObject({ error: { code: -32700 } });
	});

	it("requires the MCP JSON media type", async () => {
		const accessToken = await token("wrong-media-type", ["grove:mcp"]);
		const response = await request(accessToken, rpc(14, "tools/list"), {
			"content-type": "text/plain",
		});

		expect(response.status).toBe(415);

		expect(await responseJson(response)).toEqual({
			error: "unsupported_media_type",
			message: "MCP requests must use application/json",
		});
	});

	it("rejects an MCP body that exceeds one MiB", async () => {
		const accessToken = await token("oversized-body", ["grove:mcp"]);
		const response = await request(
			accessToken,
			JSON.stringify({ padding: "x".repeat(1024 * 1024) }),
		);

		expect(response.status).toBe(413);

		expect(await responseJson(response)).toEqual({
			error: "request_too_large",
			message: "MCP requests must not exceed 1 MiB",
		});
	});

	it("cancels a pending body read on request interruption", async () => {
		const accessToken = await token("interrupted-body", ["grove:mcp"]);
		const pulled = Promise.withResolvers<undefined>();
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					pulled.resolve(undefined);
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const controller = new AbortController();
		const incoming = new Request(`${config.resourceOrigin}/mcp`, {
			method: "POST",
			headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
			body,
			duplex: "half",
		} as RequestInit);
		const pending = runtime.runPromiseExit(handle(incoming), { signal: controller.signal });

		await pulled.promise;
		controller.abort();
		const exit = await pending;

		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("bounds streamed bytes, cancels overflow, and rejects invalid UTF-8", async () => {
		const accessToken = await token("stream-boundary", ["grove:mcp"]);
		const encoder = new TextEncoder();
		const raw = rpc(16, "tools/list", { padding: "é" });
		const encoded = encoder.encode(raw);
		const atLimit = encoder.encode(raw + " ".repeat(1024 * 1024 - encoded.byteLength));
		const split = encoded.indexOf(0xc3) + 1;
		const cases = [
			{
				chunks: [atLimit.subarray(0, split), atLimit.subarray(split)],
				length: undefined,
				status: 200,
			},
			{ chunks: [atLimit, encoder.encode(" ")], length: undefined, status: 413 },
			{ chunks: [atLimit, encoder.encode(" ")], length: "1", status: 413 },
			{ chunks: [new Uint8Array([0xc3, 0x28])], length: undefined, status: 400 },
		];

		await Promise.all(
			cases.map(async ({ chunks, length, status }) => {
				const cancel = vi.fn();
				let index = 0;
				const body = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							const chunk = chunks.at(index++);

							if (chunk) {
								controller.enqueue(chunk);
							} else {
								controller.close();
							}
						},
						cancel,
					},
					{ highWaterMark: 0 },
				);
				const headers = new Headers({
					authorization: `Bearer ${accessToken}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": MCP_PROTOCOL_VERSION,
					"mcp-method": "tools/list",
				});

				if (length) {
					headers.set("content-length", length);
				}

				const incoming = new Request(`${config.resourceOrigin}/mcp`, {
					method: "POST",
					headers,
					body,
					duplex: "half",
				} as RequestInit);
				const response = await runtime.runPromise(handle(incoming));

				expect(response.status).toBe(status);

				if (status === 200) {
					expect(await json(response)).toMatchObject({ result: { tools: [] } });
				}

				if (status === 400) {
					expect(await json(response)).toMatchObject({ error: { code: -32700 } });
				}

				if (status === 413) {
					expect(await responseJson(response)).toMatchObject({ error: "request_too_large" });
					expect(cancel).toHaveBeenCalledOnce();
				} else {
					expect(cancel).not.toHaveBeenCalled();
				}
			}),
		);
	});

	it("distinguishes insufficient admission, unknown keys, and JWKS dependency failure", async () => {
		const insufficient = await request(
			await token("scope-missing", ["grove:agent:enroll"]),
			rpc(7, "tools/list"),
		);

		expect(insufficient.status).toBe(403);

		const unknownKid = await request(
			await token("unknown-key", ["grove:mcp"], "not-in-readable-jwks"),
			rpc(8, "tools/list"),
		);

		expect(unknownKid.status).toBe(401);

		const unavailable = await makeMcpIngress({
			...config,
			jwksUrl: new URL("/unavailable", config.jwksUrl).href,
		});
		const dependencyFailure = await request(
			await token("network-failure", ["grove:mcp"]),
			rpc(9, "tools/list"),
			undefined,
			unavailable,
		);

		expect(dependencyFailure.status).toBe(503);

		expect(await json(dependencyFailure)).toEqual({
			error: "identity_provider_unavailable",
			message: "MCP identity validation is unavailable",
		});

		const dependencyToken = await token("dependency-failure", ["grove:mcp"]);
		const failures = await Promise.all(
			["/unavailable", "/malformed", "/disconnect"].map(async (path) => {
				const failedDependency = await makeMcpIngress({
					...config,
					jwksUrl: new URL(path, config.jwksUrl).href,
				});
				const response = await request(
					dependencyToken,
					rpc(12, "tools/list"),
					undefined,
					failedDependency,
				);

				return { status: response.status, body: await json(response) };
			}),
		);

		for (const failure of failures) {
			expect(failure.status).toBe(503);
			expect(failure.body).toMatchObject({ error: "identity_provider_unavailable" });
		}
	});

	it.each([
		{
			error: new ActorDatabaseError({ cause: new Error("simulated database outage") }),
			status: 503,
		},
		{ error: new ActorDenied({ reason: "private denial details" }), status: 403 },
		{ error: new ActorNotCurrent({ actorId: "private-actor-id" }), status: 403 },
		{ error: new HomeOwnerUnbound({ configuredIdentity: ownerIdentity }), status: 503 },
		{ error: new CapabilityContainmentConflict({ conflicts: [], fixes: [] }), status: 503 },
	])("sanitizes $error._tag at both authority ingress boundaries", async ({ error, status }) => {
		const authority = await runtime.runPromise(ActorAuthority);

		await Promise.all(
			(["resolveMachineIdentity", "authorizedOperations"] as const).map(async (stage) => {
				const failingRuntime = ManagedRuntime.make(
					Layer.mergeAll(
						Layer.succeed(ActorAuthority, {
							...authority,
							[stage]: () => Effect.fail(error),
						}),
						groveApi.layer,
						ProjectServiceBuildLayer,
					),
				);

				try {
					const response = await failingRuntime.runPromise(
						handle(
							new Request(`${config.resourceOrigin}/mcp`, {
								method: "POST",
								headers: {
									"content-type": "application/json",
									authorization: `Bearer ${await token("authority-failure", ["grove:mcp"])}`,
								},
								body: rpc(13, "tools/list"),
							}),
						),
					);

					expect(response.status).toBe(status);

					expect(await json(response)).toEqual(
						status === 503
							? { error: "authority_unavailable", message: "MCP actor resolution is unavailable" }
							: { error: "access_denied", message: "MCP identity is not eligible" },
					);
				} finally {
					await failingRuntime.dispose();
				}
			}),
		);
	});
});
