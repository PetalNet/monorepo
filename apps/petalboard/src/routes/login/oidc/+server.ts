import { error, redirect } from "@sveltejs/kit";

import {
	beginOidcLogin,
	getOidcConfig,
	getOidcTransactionCookie,
	safeRedirectPath,
} from "#lib/server/oidc.ts";

export const GET = async ({ cookies, url }) => {
	if (!getOidcConfig()) {
		throw error(503, "Host login is unavailable: OIDC is not configured.");
	}

	try {
		const redirectTo = safeRedirectPath(url.searchParams.get("redirectTo"), url.origin);
		const login = await beginOidcLogin(redirectTo);
		const { name, ...scope } = getOidcTransactionCookie();

		cookies.set(name, login.transaction, {
			...scope,
			httpOnly: true,
			sameSite: "lax",
			maxAge: 10 * 60,
		});

		throw redirect(302, login.url, { external: true });
	} catch (cause) {
		if (cause && typeof cause === "object" && "status" in cause) {
			throw cause;
		}

		throw error(503, "Host login is unavailable. Please try again later.");
	}
};
