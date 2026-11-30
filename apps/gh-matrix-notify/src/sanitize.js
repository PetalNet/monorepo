// Sanitization for UNTRUSTED external content (GitHub titles, bodies, logins).
// Threat model: GitHub notification content is attacker-controllable (anyone can
// open an issue, comment on a PR, or pick a display name). It must never be able
// to (a) smuggle invisible/bidi characters into the Matrix room, (b) ping people
// or rooms via Matrix mention syntax, or (c) masquerade as trusted framing text.
// Sanitized text is DATA ONLY — the formatter tags it as untrusted, and nothing
// downstream ever interprets it as an instruction.

// C0/C1 control chars (except \n, which is normalized separately) + DEL.
// oxlint-disable-next-line eslint/no-control-regex -- Stripping control characters is the point.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

// Zero-width, bidi-override, and other invisible formatting characters that can
// hide or reorder text (classic injection/obfuscation vectors).
const INVISIBLE_RE =
	/[\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD]/g;

// Matrix room-wide ping.
const AT_ROOM_RE = /@room\b/gi;

// Anything shaped like a Matrix user ID (@localpart:server), including hostnames,
// IPv4, and bracketed IPv6 — neutralize so GitHub content cannot ping a member.
const MXID_RE = /@([a-z0-9._=/+-]+:(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+))/gi;

// Our own framing marker — content must not be able to fake message structure.
const FRAMING_RE = /\[gh-notify\]/gi;

/**
 * Sanitize untrusted text for inclusion in a plain-text Matrix message.
 *
 * @param {unknown} input
 * @param {{ maxLen?: number; oneLine?: boolean }} [opts]
 * @returns {string}
 */
export function sanitize(input, { maxLen = 400, oneLine = false } = {}) {
	let s = typeof input === "string" ? input : input == null ? "" : String(input);

	s = s.replace(/\r\n?/g, "\n");
	s = s.replace(CONTROL_RE, " ");
	s = s.replace(INVISIBLE_RE, "");
	s = s.replace(AT_ROOM_RE, "[at]room");
	s = s.replace(MXID_RE, "[at]$1");
	s = s.replace(FRAMING_RE, "[gh-notify˙]"); // visibly-different lookalike token
	s = s.replace(/[ \t]+/g, " ");
	s = s.replace(/\n{3,}/g, "\n\n");
	s = s.trim();

	if (oneLine) {
		s = s.replace(/\s*\n\s*/g, " ");
	}

	if (s.length > maxLen) {
		s = `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
	}

	return s;
}

/** Single-line variant for titles, logins, repo names. */
export function sanitizeLine(input, maxLen = 120) {
	return sanitize(input, { maxLen, oneLine: true });
}

/**
 * Validate that a URL is a plain https GitHub web URL before putting it in a message. Anything else
 * (javascript:, data:, matrix.to, other hosts) → "".
 *
 * @param {unknown} url
 * @returns {string}
 */
export function safeGithubUrl(url) {
	if (typeof url !== "string" || url.length > 500) {
		return "";
	}

	let u;

	try {
		u = new URL(url);
	} catch {
		return "";
	}

	if (u.protocol !== "https:") {
		return "";
	}

	if (u.hostname !== "github.com") {
		return "";
	}

	if (u.username || u.password) {
		return "";
	}

	return u.href;
}
