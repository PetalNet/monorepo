import { operation, operationError, type OperationErrors } from "@petalnet/effect-api";
import { Effect } from "effect";

import {
	EngineAccounts,
	ThreadCreate,
	ThreadList,
	ThreadListQuery,
	ThreadSummary,
} from "../../threads/schema";
import { authorityErrors } from "../actors/api";
import {
	ThreadConflict,
	ThreadDatabaseError,
	ThreadNotFound,
	ThreadService,
	type ThreadError,
} from "./service";

export const threadErrors = {
	...authorityErrors,
	ThreadNotFound: operationError(ThreadNotFound, {
		status: 404,
		message: (error) => error.message,
	}),
	ThreadConflict: operationError(ThreadConflict, {
		status: 409,
		message: (error) => error.message,
	}),
	ThreadDatabaseError: operationError(ThreadDatabaseError, {
		status: 503,
		message: "The thread database is unavailable",
	}),
} satisfies OperationErrors<ThreadError>;

export const threadOperations = [
	operation({
		name: "thread.accounts",
		description: "List the engine accounts a thread can be assigned to.",
		method: "GET",
		path: "/engine-accounts",
		input: ThreadListQuery,
		output: EngineAccounts,
		handler: () => Effect.flatMap(ThreadService, (service) => service.accounts),
		errors: threadErrors,
	}),
	operation({
		name: "thread.create",
		description:
			"Start a thread on one engine account, fixed for its life, on behalf of the caller (or an agent's owner).",
		method: "POST",
		path: "/threads",
		input: ThreadCreate,
		output: ThreadSummary,
		handler: (input) => Effect.flatMap(ThreadService, (service) => service.create(input)),
		errors: threadErrors,
	}),
	operation({
		name: "thread.list",
		description: "List threads, newest first.",
		method: "GET",
		path: "/threads",
		input: ThreadListQuery,
		output: ThreadList,
		handler: () => Effect.flatMap(ThreadService, (service) => service.list),
		errors: threadErrors,
	}),
] as const;
