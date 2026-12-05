import { command, getRequestEvent, query } from "$app/server";
import { Effect, Schema } from "effect";

import { groveApi } from "./server/api";
import { EngineConnect } from "./server/threads/connect";
import { AccountLoginCode, AccountRef } from "./threads/schema";

export const accountConnections = query(() =>
	groveApi.run(
		Effect.flatMap(EngineConnect, (service) => service.connections),
		getRequestEvent(),
	),
);

export const beginAccountLogin = command(Schema.toStandardSchemaV1(AccountRef), async (input) => {
	const result = await groveApi.run(
		Effect.flatMap(EngineConnect, (service) => service.begin(input)),
		getRequestEvent(),
	);

	await accountConnections().refresh();

	return result;
});

export const completeAccountLogin = command(
	Schema.toStandardSchemaV1(AccountLoginCode),
	async (input) => {
		const result = await groveApi.run(
			Effect.flatMap(EngineConnect, (service) => service.complete(input)),
			getRequestEvent(),
		);

		await accountConnections().refresh();

		return result;
	},
);

export const disconnectAccount = command(Schema.toStandardSchemaV1(AccountRef), async (input) => {
	const result = await groveApi.run(
		Effect.flatMap(EngineConnect, (service) => service.disconnect(input)),
		getRequestEvent(),
	);

	await accountConnections().refresh();

	return result;
});
