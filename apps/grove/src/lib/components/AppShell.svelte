<script lang="ts">
	import { page } from "$app/state";
	import Bot from "@lucide/svelte/icons/bot";
	import Library from "@lucide/svelte/icons/library";
	import ListTodo from "@lucide/svelte/icons/list-todo";
	import Settings from "@lucide/svelte/icons/settings";
	import Sprout from "@lucide/svelte/icons/sprout";
	import type { Snippet } from "svelte";

	import AccountMenu from "./AccountMenu.svelte";

	let { children }: { children: Snippet } = $props();

	// Work and Library are views of the console at /; keep the open project when switching.
	const onConsole = $derived(
		page.url.pathname === "/" || page.url.pathname.startsWith("/projects"),
	);
	const library = $derived(onConsole && page.url.searchParams.get("view") === "library");
	const consoleHref = (view: string) => {
		const kept = ["project", "version"].flatMap((key) => {
			const value = page.url.searchParams.get(key);

			return value ? [[key, value]] : [];
		});

		return `/?${new URLSearchParams([...kept, ["view", view]])}`;
	};
	const items = $derived([
		{ href: consoleHref("work"), label: "Work", icon: ListTodo, active: onConsole && !library },
		{ href: consoleHref("library"), label: "Library", icon: Library, active: library },
		{
			href: "/threads",
			label: "Threads",
			icon: Bot,
			active: page.url.pathname.startsWith("/threads"),
		},
		{
			href: "/settings",
			label: "Settings",
			icon: Settings,
			active: page.url.pathname.startsWith("/settings"),
		},
	]);
</script>

<div class="bg-base-100 min-h-dvh">
	<aside
		class="bg-base-200 flex items-center justify-between gap-4 p-4 md:fixed md:inset-y-0 md:w-60 md:flex-col md:items-stretch md:justify-start md:p-6"
	>
		<a class="btn btn-ghost justify-start px-2 text-xl font-normal" href="/" aria-label="Grove"
			><Sprout size={24} aria-hidden={true} /><span class="hidden md:inline">Grove</span></a
		>
		<nav aria-label="Grove" class="md:mt-8 md:grow">
			<ul class="menu menu-horizontal md:menu-vertical gap-2 p-0 md:w-full">
				{#each items as item (item.label)}
					<li>
						<a
							href={item.href}
							class:menu-active={item.active}
							aria-current={item.active ? "page" : undefined}
							><item.icon size={20} aria-hidden={true} /><span class="hidden sm:inline"
								>{item.label}</span
							></a
						>
					</li>
				{/each}
			</ul>
		</nav>
		<AccountMenu />
	</aside>
	<div class="md:ms-60">{@render children()}</div>
</div>
