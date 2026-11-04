// @vitest-environment happy-dom
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import Page from "./+page.svelte";

vi.mock("$app/env/public", () => ({ PUBLIC_GOOGLE_MAPS_API_KEY: "" }));

let cleanup: (() => void) | undefined;

afterEach(() => {
	cleanup?.();
	cleanup = undefined;
});

function render(form: { errors: Record<string, string[]>; values: Record<string, string> }) {
	const target = document.createElement("div");

	document.body.append(target);
	const component = mount(Page, { target, props: { form } as never });

	cleanup = () => {
		void unmount(component);
		target.remove();
	};

	flushSync();

	return target;
}

describe("create page: rejected submit", () => {
	it("keeps Customize appearance open when it was posted open and another field failed", () => {
		const target = render({
			errors: { title: ["Title must be at least 3 characters"] },
			values: {
				title: "Hi",
				emoji: "🎉",
				primaryColor: "teal",
				secondaryColor: "pink",
				backgroundImage: "",
			},
		});

		expect(target.querySelector<HTMLSelectElement>('select[name="primaryColor"]')?.value).toBe(
			"teal",
		);

		expect(target.querySelector<HTMLInputElement>('input[name="emoji"]')?.value).toBe("🎉");
	});

	it("leaves it collapsed when it was posted collapsed and only another field failed", () => {
		const target = render({
			errors: { title: ["Title must be at least 3 characters"] },
			values: { title: "Hi" },
		});

		expect(target.querySelector('[name="primaryColor"]')).toBeNull();
	});
});
