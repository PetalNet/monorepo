import type { Cookies } from "@sveltejs/kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "./+server";

describe("OIDC callback", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each([
		["a bogus state", "__Host-oidc_tx", "bogus"],
		["a legacy transaction cookie", "oidc_tx", "expected"],
	])("rejects %s before calling the token endpoint", async (_, cookieName, state) => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("ORIGIN", "https://board.example.test");
		vi.stubEnv("OIDC_ISSUER", "https://auth.example.test");
		vi.stubEnv("OIDC_CLIENT_ID", "test-client");
		vi.stubEnv("OIDC_CLIENT_SECRET", "test-secret");

		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status: 500 }));
		const url = new URL(`https://board.example.test/login/oidc/callback?state=${state}&code=code`);
		const transaction = Buffer.from(
			JSON.stringify({ state: "expected", nonce: "nonce", verifier: "verifier" }),
		).toString("base64url");
		const cookies = {
			get: vi.fn<Cookies["get"]>((name) => (name === cookieName ? transaction : undefined)),
			getAll: vi.fn<Cookies["getAll"]>().mockReturnValue([]),
			set: vi.fn<Cookies["set"]>(),
			delete: vi.fn<Cookies["delete"]>(),
			serialize: vi.fn<Cookies["serialize"]>().mockReturnValue(""),
			parse: vi.fn<Cookies["parse"]>(),
		} satisfies Cookies;
		const event = {
			cookies,
			fetch: globalThis.fetch,
			getClientAddress: () => "127.0.0.1",
			locals: { user: null },
			params: {},
			platform: undefined,
			request: new Request(url),
			route: { id: "/login/oidc/callback" },
			setHeaders: vi.fn(),
			url,
			isDataRequest: false,
			isSubRequest: false,
			tracing: Object.create(null),
			isRemoteRequest: false,
		} satisfies Parameters<typeof GET>[0];

		await expect(GET(event)).rejects.toMatchObject({ status: 400 });

		expect(cookies.delete).toHaveBeenCalledWith("__Host-oidc_tx", { path: "/", secure: true });
		expect(fetcher).not.toHaveBeenCalled();
	});
});
