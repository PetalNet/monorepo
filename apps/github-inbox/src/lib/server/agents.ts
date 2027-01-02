import type { Cookies } from "@sveltejs/kit";

/** Holds a login, then the accounts that person calls agents in this browser. */
const cookie = "github-inbox-agents";

export const readAgents = (cookies: Cookies, login: string): ReadonlySet<string> => {
	const [owner, ...agents] = cookies.get(cookie)?.split(",") ?? [];

	return new Set(owner === login ? agents : []);
};

export const writeAgents = (cookies: Cookies, login: string, agents: readonly string[]) => {
	cookies.set(cookie, [login, ...agents].join(","), { path: "/", maxAge: 400 * 86_400 });
};
