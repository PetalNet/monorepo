<script lang="ts">
	import passed from "@primer/octicons/build/svg/check-16.svg";
	import running from "@primer/octicons/build/svg/dot-fill-16.svg";
	import open from "@primer/octicons/build/svg/git-pull-request-16.svg";
	import draft from "@primer/octicons/build/svg/git-pull-request-draft-16.svg";
	import failed from "@primer/octicons/build/svg/x-16.svg";

	import { getPulls } from "#lib/inbox.remote.ts";
	import { poll } from "#lib/poll.ts";
	import { ago } from "#lib/time.ts";

	import Octicon from "./Octicon.svelte";
	import Title from "./Title.svelte";

	const checks = {
		passed: { icon: passed, label: "Checks passed" },
		failed: { icon: failed, label: "Checks failed" },
		running: { icon: running, label: "Checks running" },
	};
	const reviews = { approved: "Approved", changes_requested: "Changes requested" };

	// Loads after the page, as it can take several seconds.
	const query = getPulls();
	const groups = $derived(
		[
			{ name: "Ready for review", drafts: false },
			{ name: "Drafts", drafts: true },
		]
			.map(({ name, drafts }) => ({
				name,
				pulls: query.current?.pulls.filter((pull) => pull.draft === drafts) ?? [],
			}))
			.filter(({ pulls }) => pulls.length > 0),
	);

	$effect(() => poll(() => query.refresh()));
</script>

{#if query.error}
	<p class="notice" role="status">
		Could not load your pull requests: {query.error.message}. Trying again every minute.
	</p>
{/if}
{#if query.current}
	{@const { fetchedAt, truncated } = query.current}
	{#if truncated}
		<p class="notice">You have more open pull requests than this page loads.</p>
	{/if}
	{#each groups as { name, pulls } (name)}
		<section class="panel">
			<h2 class="panel-header f5">{name}<span class="counter">{pulls.length}</span></h2>
			<ul>
				{#each pulls as pull (pull.url)}
					<li>
						<span class="state" class:draft={pull.draft}>
							<Octicon
								src={pull.draft ? draft : open}
								label={pull.draft ? "Draft pull request" : "Open pull request"}
							/>
						</span>
						<div>
							<h3>
								<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- Leaves for GitHub. -->
								<a href={pull.url} target="_blank" rel="noreferrer"><Title text={pull.title} /></a>
								{#if pull.checks}
									<span class="checks" data-checks={pull.checks}>
										<Octicon src={checks[pull.checks].icon} label={checks[pull.checks].label} />
									</span>
								{/if}
							</h3>
							<p>
								<span>{pull.repo}#{pull.number}</span>
								<span>updated {ago(pull.updatedAt, fetchedAt)}</span>
								{#if pull.review}
									<span data-review={pull.review}>{reviews[pull.review]}</span>
								{/if}
							</p>
						</div>
					</li>
				{/each}
			</ul>
		</section>
	{:else}
		<p class="panel empty">You have no open pull requests.</p>
	{/each}
{:else if !query.error}
	<p class="panel empty" role="status">Loading your pull requests…</p>
{/if}

<style>
	ul {
		list-style: none;
	}

	li {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: var(--base-size-12);
		padding: var(--base-size-12) var(--base-size-16);
	}

	li + li {
		border-block-start: 1px solid var(--borderColor-muted);
	}

	.state {
		padding-block-start: 2px;
		color: var(--fgColor-open);
	}

	.state.draft {
		color: var(--fgColor-muted);
	}

	h3 {
		font-size: var(--text-body-size-medium);
	}

	h3 a {
		color: inherit;
	}

	.checks {
		display: inline-flex;
		margin-inline-start: var(--base-size-4);
		vertical-align: text-bottom;
	}

	.checks[data-checks="passed"],
	[data-review="approved"] {
		color: var(--fgColor-success);
	}

	.checks[data-checks="failed"],
	[data-review="changes_requested"] {
		color: var(--fgColor-danger);
	}

	.checks[data-checks="running"] {
		color: var(--fgColor-attention);
	}

	p {
		margin: 0;
	}

	li p {
		display: flex;
		flex-wrap: wrap;
		gap: 0 var(--base-size-12);
		margin-block-start: var(--base-size-4);
		color: var(--fgColor-muted);
	}
</style>
