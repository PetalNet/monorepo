import type { Breadcrumb, ErrorEvent } from "@sentry/sveltekit";

// Error-reporting options shared by the server and browser hooks. Events must never carry
// credentials: proxy/auth headers, session cookies, OAuth callback query parameters, or
// GitHub/Bearer tokens. Scrubbing runs before any event or breadcrumb leaves the process.

const REDACTED = "[redacted]";

const SECRET_HEADER =
	/^(?:authorization|proxy-authorization|cookie|set-cookie|forwarded|x-.*|cf-.*)$/iu;
const URL_HEADER = /^(?:referer|referrer)$/iu;
const SECRET_PARAM =
	/^(?:code|state|oauth_code|oauth_state)$|token|key|secret|passw|auth|session|sig|dsn/iu;
const SECRET_KEY =
	/^(?:code|state|authorization|proxy-authorization|set-cookie)$|token|secret|passw|cookie|session|credential/iu;

const GITHUB_TOKEN = /\b(?:gh[opusr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/gu;
const BEARER_TOKEN = /\bBearer\s+[^\s"',;)}\]]+/giu;
const BASIC_AUTH = /\bBasic\s+[A-Za-z0-9+/=]{12,}/gu;
const EMBEDDED_URL = /https?:\/\/[^\s"'<>)}\]]+/giu;
const URL_USERINFO = /^(https?:\/\/)[^/@\s]+@/iu;

const URL_BREADCRUMB_KEYS = new Set(["url", "from", "to", "http.url", "url.full"]);
const QUERY_BREADCRUMB_KEYS = new Set(["url.query", "http.query"]);
const FRAGMENT_BREADCRUMB_KEYS = new Set(["url.fragment", "http.fragment"]);

function scrubTokens(text: string): string {
	return text
		.replaceAll(GITHUB_TOKEN, REDACTED)
		.replaceAll(BEARER_TOKEN, `Bearer ${REDACTED}`)
		.replaceAll(BASIC_AUTH, `Basic ${REDACTED}`);
}

function scrubQuery(rawQuery: string): string {
	const hasLeadingQuestion = rawQuery.startsWith("?");
	const params = new URLSearchParams(hasLeadingQuestion ? rawQuery.slice(1) : rawQuery);
	const names = [...new Set(params.keys())];

	for (const name of names) {
		if (SECRET_PARAM.test(name)) {
			params.set(name, REDACTED);
		} else {
			const values = params.getAll(name);

			params.delete(name);

			for (const value of values) {
				params.append(name, scrubTokens(value));
			}
		}
	}

	const scrubbed = params.toString();

	return hasLeadingQuestion && scrubbed ? `?${scrubbed}` : scrubbed;
}

function scrubUrl(rawUrl: string): string {
	const hashIndex = rawUrl.indexOf("#");
	const beforeHash = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
	const queryIndex = beforeHash.indexOf("?");
	const path = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
	const query = queryIndex === -1 ? undefined : beforeHash.slice(queryIndex + 1);
	const cleanPath = scrubTokens(path.replace(URL_USERINFO, `$1${REDACTED}@`));

	return query === undefined ? cleanPath : `${cleanPath}?${scrubQuery(query)}`;
}

function scrubText(text: string): string {
	return scrubTokens(text.replaceAll(EMBEDDED_URL, (match) => scrubUrl(match)));
}

function scrubHeaders(headers: Record<string, string>): Record<string, string> {
	const clean: Record<string, string> = {};

	for (const [name, value] of Object.entries(headers)) {
		if (SECRET_HEADER.test(name)) {
			continue;
		}

		clean[name] = URL_HEADER.test(name) ? scrubUrl(value) : scrubText(value);
	}

	return clean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubRecord(
	record: Record<string, unknown>,
	seen: WeakSet<object>,
): Record<string, unknown> {
	if (seen.has(record)) {
		return { circular: REDACTED };
	}

	seen.add(record);

	const clean: Record<string, unknown> = {};

	for (const [key, entry] of Object.entries(record)) {
		clean[key] = SECRET_KEY.test(key) ? REDACTED : scrubValue(entry, seen);
	}

	return clean;
}

function scrubValue(value: unknown, seen: WeakSet<object>): unknown {
	if (typeof value === "string") {
		return scrubText(value);
	}

	if (Array.isArray(value)) {
		if (seen.has(value)) {
			return "[circular]";
		}

		seen.add(value);

		return value.map((item) => scrubValue(item, seen));
	}

	if (isRecord(value)) {
		return scrubRecord(value, seen);
	}

	return value;
}

function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
	if (typeof crumb.message === "string") {
		crumb.message = scrubText(crumb.message);
	}

	if (isRecord(crumb.data)) {
		const seen = new WeakSet<object>([crumb.data]);
		const clean: Record<string, unknown> = {};

		for (const [key, value] of Object.entries(crumb.data)) {
			if (FRAGMENT_BREADCRUMB_KEYS.has(key)) {
				continue;
			}

			if (URL_BREADCRUMB_KEYS.has(key) && typeof value === "string") {
				clean[key] = scrubUrl(value);
			} else if (QUERY_BREADCRUMB_KEYS.has(key) && typeof value === "string") {
				clean[key] = scrubQuery(value);
			} else if (key.toLowerCase() === "headers" && isRecord(value)) {
				const stringHeaders: Record<string, string> = {};

				for (const [headerName, headerValue] of Object.entries(value)) {
					if (typeof headerValue === "string") {
						stringHeaders[headerName] = headerValue;
					}
				}

				clean[key] = scrubHeaders(stringHeaders);
			} else if (SECRET_KEY.test(key)) {
				clean[key] = REDACTED;
			} else {
				clean[key] = scrubValue(value, seen);
			}
		}

		crumb.data = clean;
	}

	return crumb;
}

function scrubEvent(event: ErrorEvent): ErrorEvent {
	delete event.user;

	if (typeof event.message === "string") {
		event.message = scrubText(event.message);
	}

	if (event.logentry) {
		if (typeof event.logentry.message === "string") {
			event.logentry.message = scrubText(event.logentry.message);
		}

		if (Array.isArray(event.logentry.params)) {
			const seen = new WeakSet<object>();

			event.logentry.params = event.logentry.params.map((param) => scrubValue(param, seen));
		}
	}

	if (event.exception?.values) {
		for (const exception of event.exception.values) {
			if (typeof exception.value === "string") {
				exception.value = scrubText(exception.value);
			}

			if (typeof exception.type === "string") {
				exception.type = scrubText(exception.type);
			}

			if (exception.stacktrace?.frames) {
				for (const frame of exception.stacktrace.frames) {
					if (isRecord(frame.vars)) {
						frame.vars = scrubRecord(frame.vars, new WeakSet());
					}
				}
			}
		}
	}

	if (event.request) {
		const { request } = event;

		delete request.cookies;
		delete request.data;
		delete request.env;

		if (request.headers) {
			request.headers = scrubHeaders(request.headers);
		}

		if (typeof request.url === "string") {
			request.url = scrubUrl(request.url);
		}

		if (typeof request.query_string === "string") {
			request.query_string = scrubQuery(request.query_string);
		} else if (Array.isArray(request.query_string)) {
			request.query_string = request.query_string.map(([name, value]) => [
				name,
				SECRET_PARAM.test(name) ? REDACTED : scrubTokens(value),
			]);
		} else if (isRecord(request.query_string)) {
			const cleanQuery: Record<string, string> = {};

			for (const [name, value] of Object.entries(request.query_string)) {
				cleanQuery[name] = SECRET_PARAM.test(name) ? REDACTED : scrubTokens(value);
			}

			request.query_string = cleanQuery;
		}
	}

	if (event.breadcrumbs) {
		for (const crumb of event.breadcrumbs) {
			scrubBreadcrumb(crumb);
		}
	}

	if (isRecord(event.extra)) {
		event.extra = scrubRecord(event.extra, new WeakSet());
	}

	if (isRecord(event.contexts)) {
		const cleanContexts: Record<string, Record<string, unknown> | undefined> = {};

		for (const [name, context] of Object.entries(event.contexts)) {
			cleanContexts[name] = isRecord(context) ? scrubRecord(context, new WeakSet()) : context;
		}

		event.contexts = cleanContexts;
	}

	if (event.tags) {
		for (const [name, value] of Object.entries(event.tags)) {
			if (typeof value === "string") {
				event.tags[name] = SECRET_KEY.test(name) ? REDACTED : scrubText(value);
			}
		}
	}

	if (event.fingerprint) {
		event.fingerprint = event.fingerprint.map((entry) => scrubText(entry));
	}

	return event;
}

export function sentryOptions({
	dsn,
	environment,
}: {
	readonly dsn: string | undefined;
	readonly environment: string | undefined;
}) {
	return {
		dsn,
		enabled: Boolean(dsn),
		environment: environment ?? "production",
		// Errors only: no performance tracing, no session replay.
		tracesSampleRate: 0,
		sendDefaultPii: false,
		beforeSend: scrubEvent,
		beforeBreadcrumb: scrubBreadcrumb,
	};
}
