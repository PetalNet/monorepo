import { command, getRequestEvent, query } from "$app/server";
import { Effect, Schema } from "effect";

import { AgentsRequest, ClearRequest, InterdiffQuery, ScanQuery, ThreadRef } from "./schema.ts";
import { writeAgents } from "./server/agents.ts";
import { api } from "./server/api.ts";
import { GitHub } from "./server/github.ts";
import { Scans } from "./server/scan.ts";
import { syncCookie } from "./server/sync.ts";

export const getInbox = query(() =>
	api.run(
		Effect.flatMap(GitHub, (github) => github.inbox),
		getRequestEvent(),
	),
);

export const getPulls = query(() =>
	api.run(
		Effect.flatMap(GitHub, (github) => github.pulls),
		getRequestEvent(),
	),
);

export const getInterdiff = query(Schema.toStandardSchemaV1(InterdiffQuery), (input) =>
	api.run(
		Effect.flatMap(GitHub, (github) => github.interdiff(input)),
		getRequestEvent(),
	),
);

export const getScan = query.batch(Schema.toStandardSchemaV1(ScanQuery), async (people) => {
	const scans = await api.run(
		Effect.flatMap(Scans, ({ get }) =>
			Effect.forEach(people, ({ login }) => get(login), { concurrency: 5 }),
		),
		getRequestEvent(),
	);

	return (_, index) => scans[index];
});

export const markRead = command(Schema.toStandardSchemaV1(ThreadRef), async ({ id }) => {
	await api.run(
		Effect.flatMap(GitHub, (github) => github.read(id)),
		getRequestEvent(),
	);
});

export const markDone = command(Schema.toStandardSchemaV1(ThreadRef), async ({ id }) => {
	await api.run(
		Effect.flatMap(GitHub, (github) => github.done(id)),
		getRequestEvent(),
	);
});

export const clearThreads = command(Schema.toStandardSchemaV1(ClearRequest), (request) =>
	api.run(
		Effect.flatMap(GitHub, (github) => github.clear(request)),
		getRequestEvent(),
	),
);

/** Keep clearing what the rules hide, once the person has seen a preview and agreed. */
export const startSync = command(() => {
	const { cookies, locals } = getRequestEvent();

	if (locals.user) {
		cookies.set(syncCookie, locals.user.login, { path: "/", maxAge: 400 * 86_400 });
	}
});

/** Replace the accounts this person calls agents. */
export const setAgents = command(Schema.toStandardSchemaV1(AgentsRequest), async ({ agents }) => {
	const event = getRequestEvent();

	if (event.locals.user) {
		writeAgents(event.cookies, event.locals.user.login, [...new Set(agents)]);
	}

	await api.run(
		Effect.flatMap(GitHub, (github) => github.forget),
		event,
	);
});
