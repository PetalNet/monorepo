import { error } from "@sveltejs/kit";

import { prisma } from "#lib/server/prisma.ts";
import { clientIp, SPOTIFY_SEARCH_LIMIT, take } from "#lib/server/rateLimit.ts";
import { searchTracks, refreshAccessToken } from "#lib/server/spotify.ts";

import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ url, locals, request, getClientAddress }) => {
	const query = url.searchParams.get("q")?.trim();
	const eventCode = url.searchParams.get("eventCode");

	if (!query || query.length > 100) {
		throw error(400, "Missing or overlong query parameter");
	}

	let userId: string;

	// Guests answering an event's song question search with the host's Spotify token. That is all the
	// token does for anyone but the host, so only events with a song question lend it, rate-limited.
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
			select: { userId: true },
		});

		if (!event) {
			throw error(404, "Event not found");
		}

		userId = event.userId;
	} else {
		// Otherwise, use the logged-in user's token (for settings/testing)
		if (!locals.user) {
			throw error(401, "Unauthorized");
		}

		userId = locals.user.id;
	}

	// Get user's Spotify token
	const user = await prisma.user.findUnique({
		where: { id: userId },
		select: {
			spotifyAccessToken: true,
			spotifyRefreshToken: true,
			spotifyTokenExpiry: true,
		},
	});

	if (!user?.spotifyAccessToken || !user.spotifyRefreshToken) {
		throw error(403, "Spotify not connected for this event");
	}

	let accessToken = user.spotifyAccessToken;

	// Refresh token if expired
	if (user.spotifyTokenExpiry && new Date() >= user.spotifyTokenExpiry) {
		try {
			const tokenData = await refreshAccessToken(user.spotifyRefreshToken);

			accessToken = tokenData.access_token;

			// Update tokens in database
			await prisma.user.update({
				where: { id: userId },
				data: {
					spotifyAccessToken: tokenData.access_token,
					spotifyRefreshToken: tokenData.refresh_token || user.spotifyRefreshToken,
					spotifyTokenExpiry: new Date(Date.now() + tokenData.expires_in * 1000),
				},
			});
		} catch (err) {
			console.error("Token refresh error:", err);

			throw error(500, "Failed to refresh Spotify token");
		}
	}

	try {
		const results = await searchTracks(query, accessToken);

		return Response.json(results);
	} catch (err) {
		console.error("Search error:", err);

		throw error(500, "Failed to search Spotify");
	}
};
