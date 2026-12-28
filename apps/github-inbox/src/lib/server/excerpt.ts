import rehypeParse from "rehype-parse";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import { unified } from "unified";

/** Roughly how many characters of a comment a row shows. */
const SHOWN = 320;
/** What starting a line costs, so lists and code run out as soon as prose of the same height. */
const LINE = 40;
/** What a picture costs: as much as the lines it is as tall as. */
const PICTURE = 2 * LINE;

const parser = unified().use(rehypeParse, { fragment: true });
/** GitHub sanitized the HTML already; this also drops the classes and data its own pages use. */
const printer = unified()
	.use(rehypeSanitize, {
		...defaultSchema,
		attributes: {
			...defaultSchema.attributes,
			a: ["href", ["target", "_blank"], ["rel", "noreferrer"]],
			img: ["src", ["loading", "lazy"], ["referrerPolicy", "no-referrer"]],
		},
	})
	.use(rehypeStringify);

type Node = ReturnType<typeof parser.parse>["children"][number];
type Element = Extract<Node, { type: "element" }>;
type Children = Element["children"];

interface Budget {
	left: number;
	/** Whether something was left out, and whether an ellipsis says so. */
	dropped: boolean;
	ellipsis: boolean;
}

const element = (
	tagName: string,
	children: Children,
	properties: Element["properties"] = {},
): Element => ({ type: "element", tagName, properties, children });

const hasClass = ({ properties: { className } }: Element, name: string) =>
	Array.isArray(className) && className.includes(name);

const toText = (node: Node): string => {
	if (node.type === "text") {
		return node.value;
	}

	return node.type === "element" ? node.children.map(toText).join("") : "";
};

const cut = (value: string, budget: Budget) => {
	let kept = "";

	for (const char of value) {
		if (budget.left <= 0) {
			budget.dropped = true;
			budget.ellipsis = true;

			// Back to the last whole word.
			return `${kept.replace(/\s+\S*$/, "")}…`;
		}

		budget.left -= char === "\n" ? LINE : 1;
		kept += char;
	}

	return kept;
};

/** GitHub's suggested change, which it lays out as a table, as the lines of a diff. */
const toDiff = (node: Node, budget: Budget): Children => {
	if (node.type !== "element") {
		return [];
	}

	const deleted = hasClass(node, "blob-code-deletion");

	if (!deleted && !hasClass(node, "blob-code-addition")) {
		return node.children.flatMap((child) => toDiff(child, budget));
	}

	if (budget.left <= 0) {
		budget.dropped = true;

		return [];
	}

	const line = cut(`${deleted ? "-" : "+"}${toText(node).trimEnd()}\n`, budget);

	return [element(deleted ? "del" : "ins", [{ type: "text", value: line }])];
};

/** An address that keeps working, unlike the ones GitHub signs for five minutes. */
const lasting = (address: string) => {
	const id = /^https:\/\/private-user-images\.[^?]*([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})/.exec(
		address,
	)?.[1];

	return id === undefined ? address : `https://github.com/user-attachments/assets/${id}`;
};

/** Shortens a comment and leaves out its quotes. */
const tidy = (nodes: readonly Node[], url: string, budget: Budget, code = false): Children =>
	nodes.flatMap((node): Children => {
		if (node.type === "text") {
			const value = code ? node.value : node.value.replace(/\s+/g, " ");

			if (value.trim() !== "" && budget.left <= 0) {
				budget.dropped = true;

				return [];
			}

			return [{ type: "text", value: value.trim() === "" ? value : cut(value, budget) }];
		}

		if (node.type !== "element" || node.tagName === "blockquote") {
			return [];
		}

		const { tagName, properties } = node;

		if (budget.left <= 0) {
			budget.dropped = true;

			return [];
		}

		if (hasClass(node, "js-suggested-changes-blob")) {
			budget.left -= LINE;

			return [element("pre", toDiff(node, budget))];
		}

		if (/^(?:br|h[1-6]|li|p|pre|tr)$/.test(tagName)) {
			budget.left -= LINE;
		}

		const inside = () => tidy(node.children, url, budget, code || tagName === "pre");

		// Comments sit under the row's own heading.
		if (/^h[1-6]$/.test(tagName)) {
			return [element("p", [element("strong", inside())])];
		}

		if (tagName === "a") {
			const { href } = properties;

			return typeof href === "string" && URL.canParse(href, url)
				? [
						element("a", inside(), {
							href: lasting(new URL(href, url).href),
							target: "_blank",
							rel: ["noreferrer"],
						}),
					]
				: inside();
		}

		if (tagName === "img") {
			budget.left -= PICTURE;

			const { src, alt, width, height } = properties;

			return [
				element("img", [], {
					src,
					alt,
					width,
					height,
					loading: "lazy",
					referrerPolicy: "no-referrer",
				}),
			];
		}

		const { id: _, ...kept } = properties;

		return [element(tagName, inside(), kept)];
	});

/**
 * The start of a comment as safe HTML, or null when nothing of it shows.
 *
 * @param html GitHub's rendering of the comment.
 * @param url Where the comment is; its relative links start there.
 */
export const excerpt = (html: string, url: string) => {
	const budget = { left: SHOWN, dropped: false, ellipsis: false };
	const tree = parser.parse(html);

	tree.children = tidy(tree.children, url, budget);

	if (budget.left === SHOWN) {
		return null;
	}

	if (budget.dropped && !budget.ellipsis) {
		tree.children.push(element("p", [{ type: "text", value: "…" }]));
	}

	return printer.stringify(printer.runSync(tree)).trim();
};
