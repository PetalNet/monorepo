import { createHash, timingSafeEqual } from "node:crypto";

import { SIGNUP_CODE } from "$app/env/private";
import { fail, redirect } from "@sveltejs/kit";

import { createUser, findUserByName, createSession } from "#lib/server/auth.ts";
import { formText } from "#lib/server/form.ts";

import type { Actions, PageServerLoad } from "./$types";

const MIN_PASSWORD_LENGTH = 8;

const digest = (value: string) => createHash("sha256").update(value).digest();

// Sign-ups need the invite code from SIGNUP_CODE; with it unset, nobody can sign up.
function codeMatches(code: string | undefined): boolean {
	const expected = SIGNUP_CODE.trim();

	return Boolean(expected) && timingSafeEqual(digest(code ?? ""), digest(expected));
}

export const load: PageServerLoad = ({ locals }) => {
	if (locals.user) {
		redirect(302, "/");
	}
};

export const actions: Actions = {
	default: async ({ request, cookies }) => {
		const data = await request.formData();
		const firstName = formText(data, "firstName")?.trim();
		const lastName = formText(data, "lastName")?.trim();
		const password = formText(data, "password");

		if (!codeMatches(formText(data, "code")?.trim())) {
			return fail(403, { error: "Sign-up needs a valid invite code", firstName, lastName });
		}

		if (!firstName || !lastName) {
			return fail(400, {
				error: "First name and last name are required",
				firstName,
				lastName,
			});
		}

		if (!password || password.length < MIN_PASSWORD_LENGTH) {
			return fail(400, {
				error: `Password must be at least ${String(MIN_PASSWORD_LENGTH)} characters`,
				firstName,
				lastName,
			});
		}

		// Check if user already exists
		const existing = await findUserByName(firstName, lastName);

		if (existing) {
			return fail(400, {
				error: "An account with this name already exists",
				firstName,
				lastName,
			});
		}

		// Create user
		const user = await createUser(firstName, lastName, password);

		// Create session
		await createSession(cookies, user.id);

		redirect(302, "/profile");
	},
};
