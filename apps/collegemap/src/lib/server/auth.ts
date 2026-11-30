import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

import { SESSION_SECRET } from "$app/env/private";
import type { Cookies } from "@sveltejs/kit";
import { eq, and } from "drizzle-orm";

import { db } from "./db";
import { users } from "./db/schema";
import type { User } from "./db/schema";

const SESSION_COOKIE = "session";

// Signs the session cookie. Read from the environment with no default: this repo is public, so
// any literal here is a published signing key, and a known key plus a user id (the ids are on
// the public calendar page) is a valid session. Not checked at import, so the build's postbuild
// analyse can load this module without a secret; the server's init hook checks it at startup,
// and every sign and verify fails closed.
export function sessionSecret(): string {
	const secret = SESSION_SECRET;

	if (!secret.trim()) {
		throw new Error(
			"SESSION_SECRET is not set. Generate one (openssl rand -base64 48) and pass it to the " +
				"container; sessions cannot be signed safely without it.",
		);
	}

	return secret;
}

// Simple hash using Web Crypto API
async function sha256(message: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(message);
	const hash = await crypto.subtle.digest("SHA-256", data);

	return Array.from(new Uint8Array(hash))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

// OWASP's argon2id baseline: 19 MiB, 2 passes, 1 lane.
const ARGON2 = { memory: 19_456, passes: 2, parallelism: 1 };
const ARGON2_PARAMS = `m=${String(ARGON2.memory)},t=${String(ARGON2.passes)},p=${String(ARGON2.parallelism)}`;
const ARGON2_PREFIX = `$argon2id$v=19$${ARGON2_PARAMS}$`;

const argon2Async = promisify(argon2);

function base64(bytes: Buffer): string {
	return bytes.toString("base64").replace(/=+$/, "");
}

async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const hash = await argon2Async("argon2id", {
		message: password,
		nonce: salt,
		tagLength: 32,
		...ARGON2,
	});

	return `${ARGON2_PREFIX}${base64(salt)}$${base64(hash)}`;
}

// Checks a stored PHC string `$argon2id$v=19$m=…,t=…,p=…$salt$hash` with its own parameters, so
// hashes made before a parameter change still verify.
async function verifyArgon2(password: string, stored: string): Promise<boolean> {
	const [, algorithm, version, params, salt, hash] = stored.split("$");
	const match = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(params);

	if (algorithm !== "argon2id" || version !== "v=19" || !match || !salt || !hash) {
		return false;
	}

	const expected = Buffer.from(hash, "base64");
	const computed = await argon2Async("argon2id", {
		message: password,
		nonce: Buffer.from(salt, "base64"),
		memory: Number(match[1]),
		passes: Number(match[2]),
		parallelism: Number(match[3]),
		tagLength: expected.length,
	});

	return timingSafeEqual(computed, expected);
}

// Accounts made before argon2id store `salt:sha256(salt + password)`.
async function verifyLegacy(password: string, stored: string): Promise<boolean> {
	const [salt, hash] = stored.split(":");

	if (!salt || !hash || !/^[0-9a-f]{64}$/.test(hash)) {
		return false;
	}

	const computed = await sha256(salt + password);

	return timingSafeEqual(Buffer.from(computed, "hex"), Buffer.from(hash, "hex"));
}

// Verifies the password, then rehashes it with the current argon2id parameters when the stored
// hash is legacy SHA-256 or uses older parameters. Login is the only time the plain password is
// available, so old accounts move to argon2id one sign-in at a time.
export async function verifyPassword(user: User, password: string): Promise<boolean> {
	const stored = user.passwordHash;
	const valid = stored.startsWith("$argon2id$")
		? await verifyArgon2(password, stored)
		: await verifyLegacy(password, stored);

	if (valid && !stored.startsWith(ARGON2_PREFIX)) {
		// A failed rehash must not fail a correct login; the next login tries again.
		try {
			await db
				.update(users)
				.set({ passwordHash: await hashPassword(password) })
				.where(eq(users.id, user.id));
		} catch (error) {
			console.error("collegemap: password rehash failed", error);
		}
	}

	return valid;
}

// Simple session token: base64(userId + ':' + signature)
async function createSessionToken(userId: string): Promise<string> {
	const signature = await sha256(userId + sessionSecret());
	const payload = `${userId}:${signature}`;

	return btoa(payload);
}

async function verifySessionToken(token: string): Promise<string | null> {
	// Outside the try: a missing secret must surface as an error, not read as "no session".
	const secret = sessionSecret();

	try {
		const payload = atob(token);
		const [userId, signature] = payload.split(":");

		if (!userId || !signature) {
			return null;
		}

		const expectedSignature = await sha256(userId + secret);

		if (signature !== expectedSignature) {
			return null;
		}

		return userId;
	} catch {
		return null;
	}
}

export async function createSession(cookies: Cookies, userId: string): Promise<void> {
	const token = await createSessionToken(userId);

	cookies.set(SESSION_COOKIE, token, {
		path: "/",
		httpOnly: true,
		secure: true,
		sameSite: "lax",
		maxAge: 60 * 60 * 24 * 30, // 30 days
	});
}

export async function getSession(cookies: Cookies): Promise<User | null> {
	const token = cookies.get(SESSION_COOKIE);

	if (!token) {
		return null;
	}

	const userId = await verifySessionToken(token);

	if (!userId) {
		return null;
	}

	const user = await db.select().from(users).where(eq(users.id, userId)).get();

	return user ?? null;
}

export function clearSession(cookies: Cookies): void {
	cookies.delete(SESSION_COOKIE, { path: "/" });
}

export async function findUserByName(firstName: string, lastName: string): Promise<User | null> {
	const user = await db
		.select()
		.from(users)
		.where(and(eq(users.firstName, firstName), eq(users.lastName, lastName)))
		.get();

	return user ?? null;
}

export async function createUser(
	firstName: string,
	lastName: string,
	password: string,
): Promise<User> {
	const passwordHash = await hashPassword(password);
	const [user] = await db.insert(users).values({ firstName, lastName, passwordHash }).returning();

	return user;
}
