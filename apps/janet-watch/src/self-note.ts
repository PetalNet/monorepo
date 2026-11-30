#!/usr/bin/env node
// self-note: post a note to Janet's Notebook room as the account in SELF_NOTE_CREDS. The note is a wake for Janet,
// who decides what to tell people; it never goes to anyone else's room.
//
//   self-note "text"      or      echo "text" | self-note
//
// The credentials file holds homeserver, room_id and access_token. The token is sent in-process, never on argv.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const credsPath =
	process.env["SELF_NOTE_CREDS"] ??
	path.join(homedir(), ".claude", "shared", "janet-notes-account.json");

let message = process.argv.slice(2).join(" ").trim();

if (!message && !process.stdin.isTTY) {
	message = readFileSync(0, "utf8").trim();
}

if (!message) {
	console.error("usage: self-note <message>   (or pipe text in)");
	process.exit(2);
}

let creds: Record<string, unknown>;

try {
	creds = JSON.parse(readFileSync(credsPath, "utf8")) as Record<string, unknown>;
} catch {
	// Never print the parse error: it can quote the file, token included.
	console.error(`self-note: cannot read ${credsPath}`);
	process.exit(1);
}

const field = (name: string): string => {
	const value = creds[name];

	if (typeof value !== "string" || !value) {
		console.error(`self-note: ${credsPath} needs ${name}`);
		process.exit(1);
	}

	return value;
};

const homeserver = field("homeserver").replace(/\/+$/u, "");
const room = field("room_id");
const token = field("access_token");

const txn = `sn${Date.now().toString()}_${Math.floor(Math.random() * 1e6).toString()}`;
const response = await fetch(
	`${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(room)}/send/m.room.message/${txn}`,
	{
		method: "PUT",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			// The edge rejects some default client user agents.
			"User-Agent": "self-note",
		},
		body: JSON.stringify({ msgtype: "m.text", body: message }),
		signal: AbortSignal.timeout(30_000),
	},
);
const body = (await response.json().catch(() => ({}))) as { event_id?: string };

if (!response.ok || !body.event_id) {
	console.error(`self-note: post failed with HTTP ${response.status.toString()}`);
	process.exit(1);
}

console.log(`self-note posted: ${body.event_id}`);
