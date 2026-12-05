import { form, getRequestEvent, query } from "$app/server";
import { redirect } from "@sveltejs/kit";
import { Effect, Schema } from "effect";

import { groveApi } from "./server/api";
import { ThreadService } from "./server/threads/service";
import { ThreadCreate, ThreadEventsQuery, ThreadMessage, ThreadRef } from "./threads/schema";

export const listThreads = query(() =>
	groveApi.run(
		Effect.flatMap(ThreadService, (service) => service.list),
		getRequestEvent(),
	),
);

export const listEngineAccounts = query(() =>
	groveApi.run(
		Effect.flatMap(ThreadService, (service) => service.accounts),
		getRequestEvent(),
	),
);

export const createThread = form(Schema.toStandardSchemaV1(ThreadCreate), async (input) => {
	await groveApi.run(
		Effect.flatMap(ThreadService, (service) => service.create(input)),
		getRequestEvent(),
	);

	await listThreads().refresh();

	return redirect(303, `/threads/${input.threadId}`);
});

export const threadEvents = query(Schema.toStandardSchemaV1(ThreadEventsQuery), (input) =>
	groveApi.run(
		Effect.flatMap(ThreadService, (service) => service.events(input)),
		getRequestEvent(),
	),
);

export const sendMessage = form(Schema.toStandardSchemaV1(ThreadMessage), async (input) => {
	await groveApi.run(
		Effect.flatMap(ThreadService, (service) => service.message(input)),
		getRequestEvent(),
	);

	await threadEvents({ threadId: input.threadId }).refresh();
});

export const stopThread = form(Schema.toStandardSchemaV1(ThreadRef), async (input) => {
	await groveApi.run(
		Effect.flatMap(ThreadService, (service) => service.stop(input)),
		getRequestEvent(),
	);

	await threadEvents({ threadId: input.threadId }).refresh();
});
