import { describe, expect, it } from "vitest";

import { GROVE_OIDC_PROVIDER_ID, groveOidc, personName } from "../src/lib/server/oidc";

describe("Grove browser OIDC policy", () => {
	it("pins Authorization Code, PKCE, canonical issuer, verified email, and browser-only credentials", () => {
		const plugin = groveOidc({
			issuer: "https://identity.example/realm/grove/",
			clientId: "grove-browser",
			clientSecret: "browser-secret",
			callbackOrigin: "https://grove.example/",
		});
		const provider = plugin.options.config[0];

		expect(provider).toMatchObject({
			providerId: GROVE_OIDC_PROVIDER_ID,
			requireIdTokenVerification: true,
			clientId: "grove-browser",
			clientSecret: "browser-secret",
			discoveryUrl: "https://identity.example/realm/grove/.well-known/openid-configuration",
			redirectURI: `https://grove.example/api/auth/callback/${GROVE_OIDC_PROVIDER_ID}`,
			responseType: "code",
			pkce: true,
			requireEmailVerification: true,
			scopes: ["openid", "profile", "email"],
		});
	});

	// Authentik sends an empty name for a user without one (Eli's first sign-in was refused).
	it("names a person whose provider sends an empty name claim", async () => {
		const provider = groveOidc({
			issuer: "https://identity.example/realm/grove",
			clientId: "grove-browser",
			clientSecret: "browser-secret",
			callbackOrigin: "https://grove.example",
		}).options.config[0];
		const mapped = await provider.mapProfileToUser?.({
			id: "sub-1",
			sub: "sub-1",
			name: "",
			preferred_username: "elisha",
			email: "eli@example.com",
			emailVerified: true,
			image: undefined,
		});

		expect(mapped).toMatchObject({ name: "elisha", emailVerified: true });
		expect(personName({ name: "  ", email: "eli@example.com" })).toBe("eli");
		expect(personName({ name: "Eli", preferredUsername: "elisha" })).toBe("Eli");
		expect(personName({ name: "x".repeat(100) })).toHaveLength(80);
	});
});
