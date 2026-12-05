import { building } from "$app/env";
import {
	DATABASE_URL,
	GROVE_ENGINE_ACCOUNTS,
	GROVE_EGRESS_ALLOW,
	GROVE_FAKE_ENGINE_IMAGE,
	GROVE_HOME_OWNER_ISSUER,
	GROVE_HOME_OWNER_SUBJECT,
	GROVE_SANDBOX_DOCKER,
	GROVE_SANDBOX_IMAGE,
} from "$app/env/private";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { mapOperationErrors } from "@petalnet/effect-api";
import { Effect, Layer, Match, Redacted } from "effect";

import { ActorAuthorityBuildLayer, ActorAuthorityLayer } from "#lib/server/actors/authority.ts";
import { GroveAuthLive } from "#lib/server/auth-runtime.ts";
import type { BrowserSessionError } from "#lib/server/auth.ts";
import { GroveAuthBuildLayer } from "#lib/server/auth.ts";

import type { AuthenticationRequired } from "./authorization";
import { projectErrors } from "./projects/api";
import type { ProjectError } from "./projects/service";
import { ProjectServiceLayer, ProjectServiceBuildLayer } from "./projects/service";
import { threadErrors } from "./threads/api";
import { EngineConnectBuildLayer, EngineConnectLayer } from "./threads/connect";
import { ThreadRunnerLayer } from "./threads/runner";
import { DEFAULT_EGRESS_ALLOW, SandboxLayer } from "./threads/sandbox";
import type { ThreadError } from "./threads/service";
import { ThreadServiceBuildLayer, ThreadServiceLayer } from "./threads/service";

type GroveFailure = AuthenticationRequired | ProjectError | ThreadError | BrowserSessionError;

const required = (value: unknown, name: string) => {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${name} is required at runtime`);
	}

	return value;
};

export const GroveServicesLayer = Layer.unwrap(
	Effect.sync(() => {
		let domain;

		if (building) {
			domain = Layer.mergeAll(
				GroveAuthBuildLayer,
				ActorAuthorityBuildLayer,
				ProjectServiceBuildLayer,
				ThreadServiceBuildLayer,
				EngineConnectBuildLayer,
			);
		} else {
			if (!DATABASE_URL) {
				throw new Error("DATABASE_URL is required at runtime");
			}

			const actorAuthority = ActorAuthorityLayer({
				homeOwner: {
					issuer: required(GROVE_HOME_OWNER_ISSUER, "GROVE_HOME_OWNER_ISSUER").replace(/\/+$/, ""),
					subject: required(GROVE_HOME_OWNER_SUBJECT, "GROVE_HOME_OWNER_SUBJECT"),
				},
			});
			const consumers = Layer.mergeAll(
				GroveAuthLive,
				ProjectServiceLayer,
				ThreadServiceLayer({ accounts: GROVE_ENGINE_ACCOUNTS ?? [] }),
			).pipe(Layer.provide(actorAuthority));
			// One supervisor per Grove process starts each queued thread's engine in its own
			// container on the host's Docker daemon (Docker-outside-of-Docker).
			const sandbox = SandboxLayer({
				docker: GROVE_SANDBOX_DOCKER ?? "docker",
				sandboxImage: GROVE_SANDBOX_IMAGE ?? "grove-sandbox:latest",
				fakeImage: GROVE_FAKE_ENGINE_IMAGE ?? "node:24-alpine",
				fakeResetInSeconds: 60,
				egressAllow:
					GROVE_EGRESS_ALLOW?.split(",")
						.map((host) => host.trim())
						.filter(Boolean) ?? DEFAULT_EGRESS_ALLOW,
			}).pipe(Layer.provide(NodeServices.layer));
			const runner = ThreadRunnerLayer({ tickMillis: 1000 }).pipe(Layer.provide(sandbox));
			// Signs a claude account in from the UI with claude's own login, run in the sandbox image.
			const connect = EngineConnectLayer({ accounts: GROVE_ENGINE_ACCOUNTS ?? [] }).pipe(
				Layer.provide(sandbox),
				Layer.provide(actorAuthority),
			);

			domain = Layer.mergeAll(actorAuthority, consumers, runner, connect).pipe(
				Layer.provide(
					PgClient.layer({
						url: Redacted.make(DATABASE_URL),
						maxConnections: 5,
					}),
				),
			);
		}

		return domain;
	}),
);

export const mapGroveFailure = (failure: GroveFailure) =>
	Match.value(failure).pipe(
		Match.tags({
			BetterAuthApiError: ({ statusCode, message }) => ({
				status: statusCode,
				message: statusCode >= 500 ? "Browser authentication is unavailable" : message,
				log: statusCode >= 500,
			}),
			BrowserAuthDatabaseError: ({ message }) => ({ status: 503, message, log: true }),
		}),
		Match.orElse(mapOperationErrors({ ...projectErrors, ...threadErrors })),
	);
