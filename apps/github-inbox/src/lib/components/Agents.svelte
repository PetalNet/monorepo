<script lang="ts">
	import { refreshAll } from "$app/navigation";
	import remove from "@primer/octicons/build/svg/x-16.svg";

	import { setAgents } from "#lib/inbox.remote.ts";

	import Octicon from "./Octicon.svelte";

	let { agents }: { agents: readonly string[] } = $props();

	// Without regard to case, as the list is in lower case.
	const pattern = String.raw`\s*@?[A-Za-z0-9][A-Za-z0-9_\-]{0,38}(\[[Bb][Oo][Tt]\])?\s*`;
	let name = $state("");
	let pending = $state(false);
	let failed = $state(false);

	const save = async (next: readonly string[]) => {
		failed = false;
		pending = true;

		try {
			await setAgents({ agents: [...next] });
			await refreshAll();

			return true;
		} catch {
			failed = true;

			return false;
		} finally {
			pending = false;
		}
	};

	const add = async (event: SubmitEvent) => {
		event.preventDefault();

		const login = name.trim().replace(/^@/, "").toLowerCase();

		if (agents.includes(login) || (await save([...agents, login]))) {
			name = "";
		}
	};
</script>

<details class="panel">
	<summary
		>Your agents {#if agents.length > 0}<span class="counter">{agents.length}</span>{/if}</summary
	>
	<div class="content">
		<p id="agents-help">
			What these accounts open goes to this page. Well-known agents, such as Copilot and Claude, are
			already included. Each browser keeps its own list, so add them wherever you use this app.
		</p>
		<form onsubmit={add}>
			<label for="agent">GitHub username</label>
			<div class="field">
				<input
					id="agent"
					bind:value={name}
					required
					{pattern}
					title="A GitHub username, such as my-agent or my-agent[bot]"
					autocapitalize="none"
					autocomplete="off"
					spellcheck="false"
					aria-describedby="agents-help"
				/>
				<button class="btn btn-sm" disabled={pending || agents.length >= 50}>Add</button>
			</div>
		</form>
		{#if agents.length > 0}
			<ul>
				{#each agents as agent (agent)}
					<li>
						{agent}
						<button
							class="btn btn-sm"
							aria-label={`Remove ${agent}`}
							disabled={pending}
							onclick={() => save(agents.filter((other) => other !== agent))}
						>
							<Octicon src={remove} />Remove
						</button>
					</li>
				{/each}
			</ul>
		{/if}
		{#if failed}<p role="alert" class="failed">Your list was not saved. Try again.</p>{/if}
	</div>
</details>

<style>
	summary {
		padding: var(--base-size-12) var(--base-size-16);
		cursor: pointer;
	}

	.content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--base-size-12);
		padding: 0 var(--base-size-16) var(--base-size-16);
	}

	p {
		max-inline-size: 42rem;
		margin: 0;
		color: var(--fgColor-muted);
	}

	label {
		font-weight: inherit;
	}

	.field {
		display: flex;
		gap: var(--base-size-8);
		margin-block-start: var(--base-size-4);
	}

	input {
		min-inline-size: 0;
		inline-size: 20rem;
		padding: 3px var(--base-size-8);
		font: inherit;
		color: inherit;
		background: var(--bgColor-default);
		border: 1px solid var(--control-borderColor-emphasis);
		border-radius: var(--borderRadius-medium);
	}

	ul {
		max-inline-size: 24rem;
		list-style: none;
	}

	li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--base-size-8);
		padding-block: var(--base-size-4);
	}

	li button {
		display: inline-flex;
		align-items: center;
		gap: var(--base-size-4);
	}

	.failed {
		color: var(--fgColor-danger);
	}
</style>
