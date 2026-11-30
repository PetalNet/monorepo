import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type * as PrismaModule from "#lib/server/prisma.ts";

import type * as SearchServer from "./+server";

vi.mock("$app/env/private", () => ({
	get DATABASE_URL() {
		return process.env.DATABASE_URL;
	},
	SPOTIFY_CLIENT_ID: "",
	SPOTIFY_CLIENT_SECRET: "",
	SPOTIFY_REDIRECT_URI: "",
	RESEND_API_KEY: "",
	EMAIL_FROM: "",
	APP_URL: "",
}));

const { searchTracks } = vi.hoisted(() => ({
	searchTracks: vi.fn(async () => ({ tracks: { items: [] } })),
}));

vi.mock("#lib/server/spotify.ts", () => ({
	searchTracks,
	getClientCredentialsToken: vi.fn(async () => "app-token"),
	invalidateClientCredentialsToken: vi.fn(),
	SpotifySearchUnauthorizedError: class extends Error {},
}));

const dir = mkdtempSync(path.join(tmpdir(), "petalboard-spotify-search-"));

process.env.DATABASE_URL = `file:${path.join(dir, "test.db")}`;

let GET: typeof SearchServer.GET;
let prisma: typeof PrismaModule.prisma;
let ip = 0;

async function search(eventCode: string, address = `198.51.100.${++ip}`) {
	const url = new URL(
		`http://localhost/api/spotify/search?q=abba&eventCode=${encodeURIComponent(eventCode)}`,
	);

	return await GET({
		url,
		locals: { user: null },
		request: new Request(url, { headers: { "cf-connecting-ip": address } }),
		getClientAddress: () => "127.0.0.1",
	} as never);
}

beforeAll(async () => {
	execFileSync("node_modules/.bin/prisma", ["migrate", "deploy"], {
		env: process.env,
		stdio: "ignore",
	});

	({ GET } = await import("./+server"));
	({ prisma } = await import("#lib/server/prisma.ts"));
}, 60_000);

afterAll(async () => {
	await prisma?.$disconnect();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
	searchTracks.mockClear();
	await prisma.user.deleteMany();

	const host = await prisma.user.create({
		data: {
			email: "host@example.test",
			passwordHash: "x",
			name: "Host",
			spotifyAccessToken: "host-access-token",
			spotifyRefreshToken: "host-refresh-token",
			spotifyTokenExpiry: new Date(Date.now() + 3_600_000),
		},
	});

	await prisma.event.create({
		data: {
			title: "Party with songs",
			date: new Date(),
			publicCode: "SONGS",
			userId: host.id,
			questions: { create: { type: "spotify_playlist", label: "Songs" } },
		},
	});

	await prisma.event.create({
		data: {
			title: "Party without songs",
			date: new Date(),
			publicCode: "NOSONGS",
			userId: host.id,
			questions: { create: { type: "text", label: "Dietary needs" } },
		},
	});
});

describe("guest Spotify search", () => {
	it("refuses an event that has no song question, without calling Spotify", async () => {
		await expect(search("NOSONGS")).rejects.toMatchObject({ status: 404 });

		expect(searchTracks).not.toHaveBeenCalled();
	});

	it("searches with the app's token, never the host's, for an event with a song question", async () => {
		const response = await search("SONGS");

		expect(response.status).toBe(200);
		expect(searchTracks).toHaveBeenCalledWith("abba", "app-token");
	});

	it("stops one address after its search budget", async () => {
		const budget = await Promise.all(
			Array.from({ length: 300 }, () => search("SONGS", "203.0.113.9")),
		);

		expect(budget.every((response) => response.status === 200)).toBe(true);

		await expect(search("SONGS", "203.0.113.9")).rejects.toMatchObject({ status: 429 });
		expect((await search("SONGS", "203.0.113.10")).status).toBe(200);
	});
});
