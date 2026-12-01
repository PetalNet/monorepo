#!/usr/bin/env node
// node topics.ts CONTENT: writes each topic's claims into its page in CONTENT, a copy of the vault's notes.
// A vault topic note holds only its title and summary; its claims are separate notes in the same tier that name it in
// their `topic` frontmatter. Each topic page gets its claims grouped under their headings (the topic's `headings`
// order first, then the rest by name), with text, source type, status and a link to the claim. Retracted and
// superseded claims go into a collapsed callout under their heading.
import fs from "node:fs";
import path from "node:path";

import YAML from "yaml";

interface Claim {
	readonly id: string;
	readonly text: string;
	readonly topic: string;
	readonly heading: string;
	readonly sourceType: string;
	readonly status: string;
	readonly reason: string | undefined;
	readonly created: string;
}

/** Splits a note into its YAML frontmatter and body. */
function split(text: string): { fields: Record<string, unknown>; body: string } {
	const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);

	if (match === null) {
		return { fields: {}, body: text };
	}

	const fields: unknown = YAML.parse(match[1] ?? "");

	return {
		fields:
			typeof fields === "object" && fields !== null ? (fields as Record<string, unknown>) : {},
		body: match[2] ?? "",
	};
}

const field = (fields: Record<string, unknown>, key: string): string | undefined => {
	const value = fields[key];

	return typeof value === "string" ? value : undefined;
};

/** `[[t-name]]` or `t-name` → `t-name`. */
const unlink = (value: string) => value.replace(/^\[\[|\]\]$/g, "");

function readClaims(dir: string): Claim[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	return fs
		.readdirSync(dir)
		.filter((name) => name.endsWith(".md"))
		.flatMap((name): Claim[] => {
			const { fields, body } = split(fs.readFileSync(path.join(dir, name), "utf8"));
			const topic = field(fields, "topic");

			if (topic === undefined) {
				return [];
			}

			return [
				{
					id: name.slice(0, -".md".length),
					// The claim is the body's first line; link lines (`- source:: …`) follow a blank line.
					text: body.split("\n")[0] ?? "",
					topic: unlink(topic),
					heading: field(fields, "heading") ?? "Notes",
					sourceType: field(fields, "source_type") ?? "unknown",
					status: field(fields, "status") ?? "active",
					reason: field(fields, "reason"),
					created: field(fields, "created") ?? "",
				},
			];
		});
}

function claimLines(tier: string, claim: Claim, prefix: string): string[] {
	const meta = [
		claim.sourceType,
		claim.status,
		...(claim.reason === undefined ? [] : [claim.reason.replace(/\s*\n\s*/g, " ")]),
	];

	// The trailing backslash is a Markdown hard line break, so the details sit on their own line under the claim.
	return [
		`${prefix}- ${claim.text}\\`,
		`${prefix}  ${meta.join(" · ")} · [[${tier}/claims/${claim.id}|${claim.id}]]`,
	];
}

function renderClaims(tier: string, order: readonly string[], claims: readonly Claim[]): string {
	const byHeading = Map.groupBy(claims, (claim) => claim.heading);
	const headings = [
		...order.filter((heading) => byHeading.has(heading)),
		...[...byHeading.keys()].filter((heading) => !order.includes(heading)).toSorted(),
	];
	const sections = headings.map((heading) => {
		const group = (byHeading.get(heading) ?? []).toSorted((a, b) =>
			a.created.localeCompare(b.created),
		);
		const active = group.filter((claim) => claim.status === "active");
		const inactive = group.filter((claim) => claim.status !== "active");
		const lines = [`## ${heading}`, "", ...active.flatMap((claim) => claimLines(tier, claim, ""))];

		if (active.length === 0) {
			lines.push("No active claims.");
		}

		if (inactive.length > 0) {
			lines.push(
				"",
				`> [!note]- Retracted or superseded (${String(inactive.length)})`,
				...inactive.flatMap((claim) => claimLines(tier, claim, "> ")),
			);
		}

		return lines.join("\n");
	});

	return sections.join("\n\n");
}

const content = process.argv[2];

if (content === undefined) {
	throw new Error("usage: node topics.ts CONTENT");
}

let pages = 0;
let listed = 0;

for (const tier of fs.readdirSync(content)) {
	const sources = path.join(content, tier, "sources");

	if (fs.existsSync(sources)) {
		const files = new Set(fs.readdirSync(sources));

		for (const name of files) {
			if (!name.startsWith("doc-") || !name.endsWith(".md")) {
				continue;
			}

			const file = path.join(sources, name);
			const { fields } = split(fs.readFileSync(file, "utf8"));
			const cites: unknown = fields["cites"];

			if (!Array.isArray(cites)) {
				continue;
			}

			const links = [...new Set<unknown>(cites)].flatMap((id) =>
				typeof id === "string" && /^src-[a-f0-9]+$/.test(id) && files.has(`${id}.md`)
					? [`- [[${tier}/sources/${id}|${id}]]`]
					: [],
			);

			if (links.length > 0) {
				fs.appendFileSync(file, `\n\n## Saved references\n\n${links.join("\n")}\n`);
			}
		}
	}

	const topicsDir = path.join(content, tier, "topics");

	if (!fs.existsSync(topicsDir)) {
		continue;
	}

	const claims = Map.groupBy(
		readClaims(path.join(content, tier, "claims")),
		(claim) => claim.topic,
	);

	for (const name of fs.readdirSync(topicsDir).filter((each) => each.endsWith(".md"))) {
		const file = path.join(topicsDir, name);
		const text = fs.readFileSync(file, "utf8");
		const { fields } = split(text);
		const order = Array.isArray(fields["headings"]) ? fields["headings"].map(String) : [];
		const own = claims.get(name.slice(0, -".md".length)) ?? [];
		const section = own.length === 0 ? "No claims yet." : renderClaims(tier, order, own);

		fs.writeFileSync(file, `${text.trimEnd()}\n\n${section}\n`);
		pages++;
		listed += own.length;
	}
}

console.log(`topics: listed ${String(listed)} claims on ${String(pages)} topic pages`);
