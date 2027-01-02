import process from "node:process";

import { building } from "$app/env";
import { GLITCHTIP_DSN, GLITCHTIP_ENV } from "$app/env/private";
import { PUBLIC_GLITCHTIP_DSN, PUBLIC_GLITCHTIP_ENV } from "$app/env/public";
import * as Sentry from "@sentry/sveltekit";
import { sequence } from "@sveltejs/kit/hooks";
import type { Handle, HandleServerError, ServerInit } from "@sveltejs/kit/hooks";
import { Effect } from "effect";

import { readAgents } from "#lib/server/agents.ts";
import { api } from "#lib/server/api.ts";
import { Auth } from "#lib/server/auth.ts";
import { sentryOptions } from "#lib/telemetry.ts";

const glitchtipDsn = building ? undefined : (GLITCHTIP_DSN ?? PUBLIC_GLITCHTIP_DSN);
const glitchtipEnv = GLITCHTIP_ENV ?? PUBLIC_GLITCHTIP_ENV;

if (glitchtipDsn) {
	Sentry.init(sentryOptions({ dsn: glitchtipDsn, environment: glitchtipEnv }));
}

export const init: ServerInit = async () => {
	await api.initialize();

	process.once("sveltekit:shutdown", () => {
		void api.dispose();
	});
};

const appHandle = api.handle(({ event, resolve }) =>
	Effect.gen(function* () {
		event.locals.user = null;

		if (!building) {
			const auth = yield* Auth;

			if (event.url.pathname.startsWith("/api/auth/")) {
				return yield* auth.handler(event.request);
			}

			const account = yield* auth.user(event.request.headers);

			event.locals.user = account && {
				...account,
				agents: readAgents(event.cookies, account.login),
			};
		}

		return yield* Effect.promise(() => Promise.resolve(resolve(event)));
	}),
);

// Without a DSN the SDK stays uninitialized and appHandle runs directly.
export const handle: Handle = glitchtipDsn ? sequence(Sentry.sentryHandle(), appHandle) : appHandle;

export const handleError: HandleServerError = glitchtipDsn
	? Sentry.handleErrorWithSentry()
	: ({ kind, error }) => {
			if (kind === "unknown") {
				console.error(error);
			}
		};
