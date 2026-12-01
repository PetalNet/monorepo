import { bucket, words, type Page, type Graph } from "./words.ts";

const left = document.querySelector(".left.sidebar");
const right = document.querySelector(".right.sidebar");
const slug = document.body.dataset["slug"] ?? "";
const root = new URL("../", import.meta.url);
const url = (s: string) => {
	const target = new URL(root);

	target.pathname += s.split("/").map(encodeURIComponent).join("/");

	return target.href;
};

const cache = new Map<string, Promise<unknown>>();

function load<T>(name: string): Promise<T> {
	if (!cache.has(name)) {
		cache.set(
			name,
			fetch(new URL(`workspace/${name}.json`, import.meta.url))
				.then((r) => {
					if (!r.ok) {
						throw new Error(`HTTP ${String(r.status)}`);
					}

					return r.json();
				})
				.catch((error: unknown) => {
					cache.delete(name);

					throw error;
				}),
		);
	}

	return cache.get(name) as Promise<T>;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
	const node = document.createElement(tag);

	if (text !== undefined) {
		node.textContent = text;
	}

	return node;
}

function link(page: string, title: string) {
	const a = el("a", title);

	a.href = url(page);

	return a;
}

function button(text: string, action: () => void) {
	const b = el("button", text);

	b.type = "button";
	b.addEventListener("click", action);

	return b;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
	const elem = document.createElementNS("http://www.w3.org/2000/svg", tag);

	for (const [key, value] of Object.entries(attrs)) {
		elem.setAttribute(key, String(value));
	}

	return elem;
}

function dot(
	view: SVGSVGElement,
	x: number,
	y: number,
	radius: number,
	note: Page,
	current = false,
) {
	const a = svg("a", { href: url(note[0]), "aria-label": note[1] });

	if (current) {
		a.setAttribute("aria-current", "page");
	}

	const title = svg("title", {});

	title.textContent = note[1];
	a.append(title, svg("circle", { cx: x, cy: y, r: radius, class: current ? "current" : "" }));
	view.append(a);
}

function openPanel(title: string) {
	const dialog = el("dialog");

	dialog.className = "vault-dialog";
	const bar = el("header");
	const heading = el("h2", title);

	heading.id = "vault-panel-title";
	dialog.setAttribute("aria-labelledby", heading.id);

	bar.append(
		heading,
		button("Close", () => {
			dialog.close();
		}),
	);

	dialog.append(bar);

	dialog.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			event.preventDefault();
			dialog.close();
		}
	});

	dialog.addEventListener(
		"close",
		() => {
			dialog.remove();
		},
		{ once: true },
	);

	document.body.append(dialog);
	dialog.showModal();

	return dialog;
}

function pagedNotes(pages: Page[], paths = false) {
	const container = el("div");
	const list = el("ul");
	let offset = 0;
	const more = button("Show more notes", appendBatch);

	function appendBatch() {
		for (const [s, title] of pages.slice(offset, offset + 40)) {
			const li = el("li");
			const a = link(s, title);

			if (paths) {
				a.append(el("small", s));
			}

			li.append(a);
			list.append(li);
		}

		offset += 40;
		more.hidden = offset >= pages.length;
	}

	container.append(list, more);
	appendBatch();

	return container;
}

function search() {
	const panel = openPanel("Search notes");
	const input = el("input");

	input.type = "search";
	input.placeholder = "Search titles and note text…";
	input.setAttribute("aria-label", "Search titles and note text");
	const status = el("p", "Type a word to find notes.");

	status.setAttribute("role", "status");
	const results = el("div");

	panel.append(input, status, results);
	input.focus();
	let seq = 0;
	let timer: number | undefined;

	input.addEventListener("input", () => {
		const run = ++seq;

		clearTimeout(timer);
		results.replaceChildren();
		const q = input.value.trim().toLowerCase();
		const terms = [...new Set(words(q))];

		if (terms.length === 0) {
			status.textContent = "Type a word to find notes.";

			return;
		}

		status.textContent = "Searching…";

		const showResults = async () => {
			try {
				const [pages, shards] = await Promise.all([
					load<Page[]>("pages"),
					Promise.all(
						terms.map(async (t) => {
							const shard = await load<Record<string, number[]>>(
								`words-${String(bucket(t.slice(0, 2)))}`,
							);

							return new Set(
								Object.entries(shard)
									.filter(([word]) => word.startsWith(t))
									.flatMap(([, ids]) => ids),
							);
						}),
					),
				]);

				if (run !== seq || !panel.open) {
					return;
				}

				const smallest = shards.reduce((a, b) => (a.size < b.size ? a : b));
				const matches = [...smallest]
					.filter((id) => shards.every((set) => set.has(id)))
					.flatMap((id) => (pages[id] ? [pages[id]] : []));
				const score = ([, title]: Page) => Number(title.toLowerCase().includes(q));

				status.textContent = `${String(matches.length)} notes`;

				results.append(
					pagedNotes(
						matches.toSorted((a, b) => score(b) - score(a)),
						true,
					),
				);
			} catch {
				if (run === seq) {
					status.textContent = "Search could not load. Edit your search to retry.";
				}
			}
		};

		timer = window.setTimeout(() => {
			void showResults();
		}, 120);
	});
}

async function globalGraph() {
	const panel = openPanel("Vault graph");

	panel.classList.add("vault-wide");
	const status = el("p", "Loading connections…");

	panel.append(status);

	try {
		const [pages, { points, edges, unlinked }] = await Promise.all([
			load<Page[]>("pages"),
			load<Graph>("graph"),
		]);

		if (!panel.open) {
			return;
		}

		const byId = new Map(points.map(([id, x, y]) => [id, [x, y] as const]));
		const alone = unlinked.flatMap((id) => (pages[id] ? [pages[id]] : []));

		status.textContent = `${String(pages.length)} notes · ${String(edges.length)} connections`;
		const tools = el("div");

		tools.className = "graph-tools";
		const frame = el("div");

		frame.className = "graph-frame";
		const view = svg("svg", { "aria-label": "Linked notes in the vault" });

		frame.append(view);
		let zoom = 1;
		const scale = (by: number) => {
			zoom = Math.max(1, Math.min(8, zoom * by));
			view.style.width = `${String(zoom * 100)}%`;
			view.style.height = view.style.width;

			for (const circle of view.querySelectorAll("circle")) {
				circle.setAttribute("r", String(r / zoom));
			}
		};

		tools.append(
			button("Zoom in", () => {
				scale(1.5);
			}),
			button("Zoom out", () => {
				scale(1 / 1.5);
			}),
		);

		let xmin = points[0]?.[1] ?? 0;
		let xmax = xmin;
		let ymin = points[0]?.[2] ?? 0;
		let ymax = ymin;

		for (const [, x, y] of points) {
			xmin = Math.min(x, xmin);
			xmax = Math.max(x, xmax);
			ymin = Math.min(y, ymin);
			ymax = Math.max(y, ymax);
		}

		const w = Math.max(0.01, xmax - xmin);
		const h = Math.max(0.01, ymax - ymin);
		const r = Math.max(w, h) / 250;

		view.setAttribute("viewBox", [xmin - 3 * r, ymin - 3 * r, w + 6 * r, h + 6 * r].join(" "));

		for (const [a, b] of edges) {
			const start = byId.get(a);
			const end = byId.get(b);

			if (start && end) {
				view.append(svg("line", { x1: start[0], y1: start[1], x2: end[0], y2: end[1] }));
			}
		}

		for (const [id, x, y] of points) {
			const page = pages[id];

			if (page) {
				dot(view, x, y, r, page, page[0] === slug);
			}
		}

		const details = el("details");

		details.append(el("summary", `Unlinked authored notes (${String(alone.length)})`));

		details.addEventListener("toggle", () => {
			if (!details.open || details.children.length > 1) {
				return;
			}

			details.append(pagedNotes(alone));
		});

		panel.append(tools, details, frame);
	} catch {
		status.textContent = "The graph could not load. Close and reopen it to retry.";
	}
}

async function localGraph() {
	const section = el("section");

	section.className = "vault-local";
	section.append(el("h2", "Local graph"));
	const status = el("p");

	section.append(status);
	right?.prepend(section);

	try {
		const shard = await load<Record<string, Page[]>>(`local-${String(bucket(slug))}`);
		const notes = (Object.hasOwn(shard, slug) ? shard[slug] : undefined) ?? [];
		const view = svg("svg", {
			viewBox: "0 0 220 144",
			"aria-label": "This note and its linked notes",
		});
		const visible = notes.slice(0, 24);
		const positions = visible.map((_, i) => {
			const a = (2 * Math.PI * i) / visible.length - 0.8;

			return [110 + 80 * Math.cos(a), 72 + 51 * Math.sin(a)] as const;
		});

		for (const [x, y] of positions) {
			view.append(svg("line", { x1: 110, y1: 72, x2: x, y2: y }));
		}

		for (const [i, [x, y]] of positions.entries()) {
			const note = notes[i];

			if (note) {
				dot(view, x, y, 4, note);
			}
		}

		dot(view, 110, 72, 6, [slug, document.querySelector("h1")?.textContent ?? "This note"], true);
		status.before(view);

		status.textContent =
			notes.length > 0
				? `${visible.length < notes.length ? "Showing 24 of " : ""}${String(notes.length)} linked ${notes.length === 1 ? "note" : "notes"}`
				: "No linked notes";

		if (visible.length < notes.length) {
			const all = el("details");

			all.append(el("summary", "All linked notes"));

			all.addEventListener("toggle", () => {
				if (all.open && all.children.length === 1) {
					all.append(pagedNotes(notes));
				}
			});

			section.append(all);
		}
	} catch {
		status.textContent = "Local graph unavailable.";
	}

	section.append(
		button("Open vault graph", () => {
			void globalGraph();
		}),
	);
}

if (left && slug) {
	const nav = el("nav");

	nav.className = "vault-nav";
	nav.setAttribute("aria-label", "Vault workspace");
	const find = button("Search notes", search);

	find.append(el("kbd", "⌘ / Ctrl K"));
	const files = el("div");

	files.className = "vault-files";
	files.append(el("h2", "Files"));

	for (const [dir, label] of [
		["memory", "Memory"],
		["personal", "Personal"],
		["agent", "Agent"],
		["shared", "Shared"],
	] as const) {
		const a = link(`${dir}/index`, label);

		if (slug.startsWith(`${dir}/`)) {
			a.classList.add("selected");
			a.setAttribute("aria-current", "location");
		}

		files.append(a);
	}

	nav.append(
		find,
		button("Vault graph", () => {
			void globalGraph();
		}),
		files,
	);

	left.append(nav);

	document.addEventListener("keydown", (e) => {
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
			e.preventDefault();

			if (!document.querySelector(".vault-dialog[open]")) {
				search();
			}
		}
	});

	if (right) {
		await localGraph();
	}
}
