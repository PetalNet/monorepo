import { PUBLIC_GLITCHTIP_DSN, PUBLIC_GLITCHTIP_ENV } from "$app/env/public";
import * as Sentry from "@sentry/sveltekit";
import type { HandleClientError } from "@sveltejs/kit/hooks";

import { sentryOptions } from "#lib/telemetry.ts";

if (PUBLIC_GLITCHTIP_DSN) {
	Sentry.init(sentryOptions({ dsn: PUBLIC_GLITCHTIP_DSN, environment: PUBLIC_GLITCHTIP_ENV }));
}

export const handleError: HandleClientError = PUBLIC_GLITCHTIP_DSN
	? Sentry.handleErrorWithSentry()
	: ({ kind, error }) => {
			if (kind === "unknown") {
				console.error(error);
			}
		};
