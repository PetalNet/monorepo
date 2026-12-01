import { describe, expect, it } from "@effect/vitest";

import { secretRules } from "../src/secrets.ts";

describe("secret scan", () => {
	it("does not treat ordinary prose about keys and tokens as a secret", () => {
		expect(
			secretRules(["token: /home/agent/.claude/shared/github-pat, key = per-claim-retrieval"]),
		).toEqual([]);

		expect(
			secretRules([`api_key = "${["9f8e7d6c", "5b4a3f2e", "1d0c9b8a", "7f6e5d4c"].join("")}"`]),
		).toEqual(["generic-api-key"]);
	});
});

describe("secret rules", () => {
	it.each([
		["a password with punctuation", `DB_PASSWORD=${["Xk9pQ2", "vL7mWz!"].join("")}`],
		["a quoted password", `password: '${["Tq7#mZ2", "@vR9k"].join("")}'`],
		["a JSON secret", `{"secret":"${["3f9a2b1c", "8d7e6f50", "a1b2c3d4", "e5f60718"].join("")}"}`],
		["a token header", `Authorization: Token ${["9f8e7d6c5b4a", "3f2e1d0c9b8a"].join("")}`],
		[
			"a Proxmox API token",
			`PVEAPIToken=root@pam!janet=${["3f9a2b1c-8d7e", "-4f50-a1b2-c3d4e5f60718"].join("")}`,
		],
		["a Hugging Face token", `hf_${"aB3dE6gH9j".repeat(3)}xyz`],
		[
			"a Matrix token for a short user name",
			["syt", "amFuZXQ", "aBcDeFgHiJkLmNoPqRsT", "1a2B3c"].join("_"),
		],
		["a TOTP seed", ["otpauth://totp/Lab:janet?sec", "ret=JBSWY3DPEHPK3PXP"].join("")],
		["a passphrase", `passphrase: ${["correct7", "horse9battery"].join("-")}`],
		["an sshpass password", `sshpass -p '${["hunter", "2box"].join("")}' ssh root@host`],
		["a curl user password", `curl -sk -u admin:${["pl41n", "text"].join("")} https://host/api`],
		["a password in prose", `Temp password for the new account: \`${["Rk4m", "Wz8q"].join("")}\``],
		["a quoted password in a sentence", `the password is '${["blue", "Kite7"].join("")}' for now`],
		["an SSHPASS variable", `SSHPASS='${["tr0ut", "Lake"].join("")}' sshpass -e ssh root@host`],
		["an exported password variable", `export DB_PASS=${["m4ple", "Tree"].join("")}`],
		["a printed password variable", `TEMP_PASSWORD:${["Cedar", "-r7vine"].join("")}`],
		["a printed PW variable", `TEMP_PW:${["Cedar", "-r7vine"].join("")}`],
	])("flags %s", (_, text) => {
		expect(secretRules([text])).not.toEqual([]);
	});

	it.each([
		["a file path after a keyword", "token: /home/agent/.claude/shared/github-pat2"],
		["a URL after a keyword", "api key: https://example.org/docs/v2/keys"],
		["prose about keys", "The retrieval key: per-claim indexing, see section 3."],
		["a claim ID", "key claim c-7f3k2abc supports this"],
		["an sshpass variable", 'sshpass -p "$PW" ssh root@host'],
		["a curl user variable", 'curl -u "admin:$PASS" https://host/api'],
		["a curl -u at the end of a line", "curl -sk https://host -u\n03:04:05 next line"],
		[
			"a command named after a password",
			"Reset the password with `vault-drop` and `authentik-reset`",
		],
		["a password placeholder", "password: `<the new password>` and `$PASSWORD`"],
		["a password flag", "set the password with `--password-stdin` instead"],
		["a password from a variable", 'SSHPASS="$PW" sshpass -e ssh root@host'],
		["a password from a command", "export DB_PASS=$(vault get db-pass)"],
		["a boolean password setting", "MYSQL_ALLOW_EMPTY_PASSWORD=yes"],
		["the passwd file", 'cat /etc/passwd | grep -E "agent1|janet2"'],
		["a password file path", "PGPW=$(tr -d '\\n' < /srv/db/postgres-password | sed 's/x1//')"],
		["a selector near a password", "const pwd = p.locator('input[type=\"password\"]').first();"],
		["a later sentence", "Drop the password) then watch `deploy-2.log` for errors"],
		["a password variable name", "PASSWORD=ADMIN_PASSWORD"],
		["test-runner output", "--- PASS: TestRetry2 (0.00s)"],
		["the working directory", "PWD=/home/agent/work2 and echo $PWD:/opt/bin3"],
		["a PW variable from a command", 'JPW=$(vault get janet-pw); TEMP_PW:"+pw2)'],
	])("leaves %s alone", (_, text) => {
		expect(secretRules([text])).toEqual([]);
	});
});
