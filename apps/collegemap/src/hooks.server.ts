import { building } from "$app/env";
import type { Handle, ServerInit } from "@sveltejs/kit/hooks";

import { getSession, sessionSecret } from "#lib/server/auth.ts";

// Refuse to start without a session secret, rather than serve pages that fail on first login.
export const init: ServerInit = () => {
	if (!building) {
		sessionSecret();
	}
};

// Browsers drop the Secure session cookie over plain HTTP, so send http:// visitors to https://
// first. Tunnel traffic always reaches Traefik's :80 entrypoint, so its visitor's scheme is in
// Cloudflare's Cf-Visitor header; LAN clients reach Traefik directly, which sets X-Forwarded-Proto.
function plainHttp(headers: Headers): boolean {
	const visitor = headers.get("cf-visitor");

	return visitor
		? visitor.includes('"scheme":"http"')
		: headers.get("x-forwarded-proto") === "http";
}

export const handle: Handle = async ({ event, resolve }) => {
	if (plainHttp(event.request.headers)) {
		return new Response(null, {
			status: 308,
			headers: { location: `https://${event.url.host}${event.url.pathname}${event.url.search}` },
		});
	}

	event.locals.user = await getSession(event.cookies);

	return resolve(event);
};
