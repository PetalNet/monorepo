import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, vi } from "vitest";

import { Auth } from "../src/lib/server/auth.ts";

const jar = vi.hoisted(() => new Map<string, string>());

vi.mock("$app/server", () => ({
	getRequestEvent: () => ({
		cookies: { set: (name: string, value: string) => jar.set(name, encodeURIComponent(value)) },
	}),
}));

afterEach(() => {
	vi.unstubAllGlobals();
});

const baseUrl = "https://inbox.example.com";
const headers = () =>
	new Headers({
		host: "inbox.example.com",
		cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
	});

layer(Auth.layer({ baseUrl, secret: "s".repeat(32), clientId: "id", clientSecret: "secret" }))(
	"Auth",
	(it) => {
		it.effect("renews an expired token once for requests that send the same cookie", () => {
			const renewals: (string | null)[] = [];

			vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
				const request = new Request(input, init);

				if (request.url === "https://api.github.com/user/emails") {
					return Response.json([{ email: "me@example.com", primary: true, verified: true }]);
				}

				if (request.url === "https://api.github.com/user") {
					return Response.json({ id: 1, login: "me", email: "me@example.com", avatar_url: null });
				}

				const form = new URLSearchParams(await request.text());

				if (form.get("grant_type") !== "refresh_token") {
					return Response.json({ access_token: "old", refresh_token: "once", expires_in: 1 });
				}

				renewals.push(form.get("refresh_token"));

				// GitHub takes a refresh token once.
				return renewals.length === 1
					? Response.json({ access_token: "new", refresh_token: "next", expires_in: 28_800 })
					: Response.json({ error: "bad_refresh_token" });
			});

			return Effect.gen(function* () {
				const auth = yield* Auth;
				const page = new URL(yield* auth.signIn(headers(), "/"));
				const callback = new URL("/api/auth/callback/github", baseUrl);

				callback.searchParams.set("code", "code");
				callback.searchParams.set("state", page.searchParams.get("state") ?? "");

				const response = yield* auth.handler(new Request(callback, { headers: headers() }));

				for (const cookie of response.headers.getSetCookie()) {
					const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];

					jar.set(name, value);
				}

				const sent = headers();
				const users = yield* Effect.all([auth.user(sent), auth.user(sent)], {
					concurrency: "unbounded",
				});
				const late = yield* auth.user(sent);

				expect([...users, late].map((user) => user?.token)).toEqual(["new", "new", "new"]);

				expect(renewals).toEqual(["once"]);
			});
		});
	},
);
