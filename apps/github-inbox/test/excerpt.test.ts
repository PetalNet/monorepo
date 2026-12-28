import { describe, expect, it } from "vitest";

import { excerpt } from "../src/lib/server/excerpt.ts";

const show = (html: string) =>
	excerpt(html, "https://github.com/flint-fyi/flint/pull/1#issuecomment-2");
const link = (href: string, label: string) =>
	`<a href="${href}" target="_blank" rel="noreferrer">${label}</a>`;

describe("excerpt", () => {
	it("lets no script or style through, even if GitHub did", () => {
		const html = show(
			'<p style="color: red" onclick="x()">a<script>x()</script><a href="javascript:x()">b</a><img src="data:x" onerror="x()"></p>',
		);

		expect(html).toContain("a");

		expect(html).not.toMatch(/style|script|onclick|onerror|data:/);
	});

	it("links a picture to an address that outlasts its signature", () => {
		const id = "0466b214-7469-47ca-9e5c-b58bc057c025";
		const signed = `https://private-user-images.githubusercontent.com/1/2-${id}.png?jwt=x`;

		expect(show(`<p><a href="${signed}"><img alt="shot" src="${signed}"></a></p>`)).toBe(
			`<p>${link(
				`https://github.com/user-attachments/assets/${id}`,
				`<img src="${signed}" alt="shot" loading="lazy" referrerpolicy="no-referrer">`,
			)}</p>`,
		);
	});

	it("resolves links against the comment", () => {
		expect(show('<p><a class="x" href="/a/b">c</a></p>')).toBe(
			`<p>${link("https://github.com/a/b", "c")}</p>`,
		);
	});

	it("shows a suggested change as a diff", () => {
		expect(
			show(
				'<div class="js-suggested-changes-blob"><div>Suggested change</div><table><tbody><tr><td class="blob-num"></td><td class="blob-code-deletion">a <span>b</span></td></tr><tr><td class="blob-code-addition">c</td></tr></tbody></table></div>',
			),
		).toBe("<pre><del>-a b\n</del><ins>+c\n</ins></pre>");
	});

	it("shows nothing for a comment that only quotes", () => {
		expect(show("<blockquote><p>asked</p></blockquote>\n")).toBeNull();
	});

	it("shortens without cutting through markup", () => {
		const html = show(`<p><strong>${"word ".repeat(100)}</strong></p><p>next</p>`) ?? "";

		expect(html).toMatch(/^<p><strong>word .*…<\/strong><\/p>$/);

		expect(html.length).toBeLessThan(360);

		expect(show(`<ul>${"<li>item</li>".repeat(20)}</ul>`)).toMatch(/^<ul>.*<\/ul><p>…<\/p>$/);
	});
});
