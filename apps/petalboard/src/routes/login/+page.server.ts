import { redirect } from "@sveltejs/kit";

import { safeRedirectPath } from "#lib/server/oidc.ts";

export const load = async ({ locals, url }) => {
	const redirectTo = safeRedirectPath(url.searchParams.get("redirectTo"), url.origin);

	if (locals.user) {
		throw redirect(303, redirectTo);
	}

	return { redirectTo };
};
