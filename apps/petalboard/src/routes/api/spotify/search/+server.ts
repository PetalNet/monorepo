import { error } from "@sveltejs/kit";

import { prisma } from "#lib/server/prisma.ts";
import { clientIp, SPOTIFY_SEARCH_LIMIT, take } from "#lib/server/rateLimit.ts";
import {
	getClientCredentialsToken,
	invalidateClientCredentialsToken,
	searchTracks,
	SpotifySearchUnauthorizedError,
	type SpotifySearchResult,
} from "#lib/server/spotify.ts";

import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ url, locals, request, getClientAddress }) => {
	const query = url.searchParams.get("q")?.trim();
	const eventCode = url.searchParams.get("eventCode");

	if (!query || query.length > 100) {
		throw error(400, "Missing or overlong query parameter");
	}

	// Search runs on the app's client-credentials token, never the host's. Guests may still search
	// only for an event with a song question, rate-limited, so the event code bounds anonymous use.
	if (eventCode) {
		if (
			!take(
				`spotify-search:${clientIp(request, getClientAddress)}`,
				SPOTIFY_SEARCH_LIMIT.limit,
				SPOTIFY_SEARCH_LIMIT.windowMs,
			)
		) {
			throw error(429, "Too many searches. Try again in a few minutes.");
		}

		const event = await prisma.event.findFirst({
			where: { publicCode: eventCode, questions: { some: { type: "spotify_playlist" } } },
			select: { id: true },
		});

		if (!event) {
			throw error(404, "Event not found");
		}
	} else if (!locals.user) {
		throw error(401, "Unauthorized");
	}

	try {
		let results: SpotifySearchResult;

		const token = await getClientCredentialsToken();

		try {
			results = await searchTracks(query, token);
		} catch (err) {
			if (!(err instanceof SpotifySearchUnauthorizedError)) {
				throw err;
			}

			invalidateClientCredentialsToken(token);
			results = await searchTracks(query, await getClientCredentialsToken());
		}

		return Response.json(results);
	} catch (err) {
		console.error("Search error:", err);

		throw error(500, "Failed to search Spotify");
	}
};
