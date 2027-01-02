import process from "node:process";

import { building } from "$app/env";
import type { ServerInit } from "@sveltejs/kit/hooks";
import { Effect } from "effect";

import { readAgents } from "#lib/server/agents.ts";
import { api } from "#lib/server/api.ts";
import { Auth } from "#lib/server/auth.ts";

export const init: ServerInit = async () => {
	await api.initialize();

	process.once("sveltekit:shutdown", () => {
		void api.dispose();
	});
};

export const handle = api.handle(({ event, resolve }) =>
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
