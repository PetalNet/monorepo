import { error, redirect } from "@sveltejs/kit";

import { createSession } from "#lib/server/auth.ts";
import {
	decodeTransaction,
	exchangeOidcCode,
	findOrCreateOidcUser,
	getOidcConfig,
	getOidcTransactionCookie,
	safeRedirectPath,
	sameOidcValue,
} from "#lib/server/oidc.ts";
import { prisma } from "#lib/server/prisma.ts";

export const GET = async ({ url, cookies }) => {
	const { name, ...scope } = getOidcTransactionCookie();
	const transaction = decodeTransaction(cookies.get(name));

	cookies.delete(name, scope);

	if (
		url.searchParams.has("error") ||
		!transaction ||
		!sameOidcValue(url.searchParams.get("state") || "", transaction.state)
	) {
		throw error(400, "Invalid OIDC login response.");
	}

	const code = url.searchParams.get("code");

	if (!code) {
		throw error(400, "Invalid OIDC login response.");
	}

	if (!getOidcConfig()) {
		throw error(503, "Host login is unavailable: OIDC is not configured.");
	}

	try {
		const claims = await exchangeOidcCode(code, transaction);
		const email = claims?.email;

		if (!claims || !email) {
			throw error(403, "Not authorised for PetalBoard hosting.");
		}

		const user = await findOrCreateOidcUser(prisma, {
			sub: claims.sub,
			email,
			name: claims.name,
			preferred_username: claims.preferred_username,
		});

		if (!user) {
			throw error(403, "Not authorised for PetalBoard hosting.");
		}

		await createSession(user.id, cookies);

		throw redirect(303, safeRedirectPath(transaction.redirectTo, url.origin));
	} catch (cause) {
		if (cause && typeof cause === "object" && "status" in cause) {
			throw cause;
		}

		throw error(503, "Host login is unavailable. Please try again later.");
	}
};
