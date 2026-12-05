import { command, getRequestEvent } from "$app/server";
import { Schema } from "effect";

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

/**
 * The browser reports an unexpected error it rendered as an error page, so it reaches the server's
 * log next to server errors. Only signed-in browsers report, and the text is JSON-encoded: it is
 * the browser's, and must stay one log line.
 */
export const reportClientError = command(
	Schema.toStandardSchemaV1(
		Schema.Struct({ path: text(500), message: text(2000), stack: text(8000) }),
	),
	(report) => {
		if (!getRequestEvent().locals.actor) {
			return;
		}

		console.error(`Grove browser error ${JSON.stringify(report)}`);
	},
);
