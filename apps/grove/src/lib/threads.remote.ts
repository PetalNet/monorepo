import { form, getRequestEvent, query } from "$app/server";
import { redirect } from "@sveltejs/kit";
import { Effect, Schema } from "effect";

import { groveApi } from "./server/api";
import { ThreadService } from "./server/threads/service";
import { ThreadCreate } from "./threads/schema";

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

	return redirect(303, "/threads");
});
