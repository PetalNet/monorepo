import { building, dev } from "$app/env";
import { defineEnvVars } from "@sveltejs/kit/env";
import { Schema } from "effect";

const required = <S extends Schema.Codec<string>>(schema: S) =>
	Schema.toStandardSchemaV1(building ? Schema.optional(schema) : schema);

const origin = Schema.NonEmptyString.check(
	Schema.makeFilter((value) => {
		const url = URL.parse(value);

		return (
			(url?.origin === value.replace(/\/$/, "") &&
				(url.protocol === "https:" || (dev && url.hostname === "localhost"))) ||
			"expected an HTTPS origin, such as https://inbox.example.com"
		);
	}),
);

const optionalDsn =
	({ allowHttp }: { allowHttp: boolean }) =>
	(value: string | undefined): string | undefined => {
		const trimmed = value?.trim();

		if (!trimmed) {
			return undefined;
		}

		const url = URL.parse(trimmed);

		if (url === null || (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:"))) {
			throw new Error(
				allowHttp
					? "expected a GlitchTip/Sentry DSN URL"
					: "expected an HTTPS GlitchTip/Sentry DSN URL",
			);
		}

		return trimmed;
	};

const optionalString = (value: string | undefined): string | undefined => {
	const trimmed = value?.trim();

	if (!trimmed) {
		return undefined;
	}

	return trimmed;
};

export const variables = defineEnvVars({
	BETTER_AUTH_SECRET: {
		public: false,
		static: false,
		description: "Encrypts sessions and GitHub tokens in cookies. Changing it signs everyone out.",
		schema: required(Schema.String.check(Schema.isMinLength(32))),
	},
	BETTER_AUTH_URL: {
		public: false,
		static: false,
		description: "Origin people open the app at, such as http://localhost:5173 in development.",
		schema: required(origin),
	},
	GITHUB_CLIENT_ID: {
		public: false,
		static: false,
		description:
			"Client ID of a GitHub OAuth App. A GitHub App does not work: its tokens cannot read notifications.",
		schema: required(Schema.NonEmptyString),
	},
	GITHUB_CLIENT_SECRET: {
		public: false,
		static: false,
		description: "Client secret of the same OAuth App.",
		schema: required(Schema.NonEmptyString),
	},
	PLAUSIBLE_ORIGIN: {
		public: false,
		static: false,
		description:
			"Origin of a Plausible server that counts visits, under this app's host name. Without it, nothing does.",
		schema: Schema.toStandardSchemaV1(Schema.optional(origin)),
	},
	GLITCHTIP_DSN: {
		public: false,
		static: false,
		description:
			"GlitchTip (Sentry-compatible) DSN for server errors. Falls back to PUBLIC_GLITCHTIP_DSN when unset; empty disables reporting.",
		schema: optionalDsn({ allowHttp: true }),
	},
	GLITCHTIP_ENV: {
		public: false,
		static: false,
		description:
			"Environment label for server error reports. Falls back to PUBLIC_GLITCHTIP_ENV, then production.",
		schema: optionalString,
	},
	PUBLIC_GLITCHTIP_DSN: {
		public: true,
		static: false,
		description:
			"GlitchTip (Sentry-compatible) DSN for browser errors (and server errors when GLITCHTIP_DSN is unset). Empty disables reporting.",
		schema: optionalDsn({ allowHttp: dev }),
	},
	PUBLIC_GLITCHTIP_ENV: {
		public: true,
		static: false,
		description: "Environment label for browser error reports (default: production).",
		schema: optionalString,
	},
});
