import { groveDevControlPlaneEnabled } from "#lib/server/dev-guard.ts";

import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = ({ locals }) => ({
	devBrowserLogs: groveDevControlPlaneEnabled(),
	// Every signed-in page shares one shell; the sign-in card stands alone.
	signedIn: Boolean(locals.actor),
});
