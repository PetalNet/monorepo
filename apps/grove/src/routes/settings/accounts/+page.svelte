<script lang="ts">
	import {
		accountConnections,
		beginAccountLogin,
		completeAccountLogin,
		disconnectAccount,
	} from "#lib/accounts.remote.ts";

	const connections = accountConnections();
	const data = $derived(await connections);
	let busy = $state("");
	let error = $state<{ accountId: string; message: string } | undefined>();
	let codes = $state<Record<string, string>>({});

	const run = async (accountId: string, action: () => Promise<unknown>) => {
		busy = accountId;
		error = undefined;

		try {
			await action();
		} catch (cause) {
			error = { accountId, message: cause instanceof Error ? cause.message : "That did not work." };
			// A refused code ends the sign-in, so show what is left of it.
			await connections.refresh();
		} finally {
			busy = "";
		}
	};

	const expiry = (value: string | null) =>
		value ? ` until ${new Date(value).toLocaleString()}` : "";
</script>

<svelte:head><title>Engine accounts · Grove</title></svelte:head>

<main class="mx-auto w-full max-w-xl px-4 py-8 sm:px-8">
	<a class="link" href="/settings">Back to settings</a>
	<h1 class="mt-8 mb-2 text-2xl font-medium">Engine accounts</h1>
	<p class="mb-8 text-sm">
		Connect each Claude subscription once. Grove runs Claude Code's own sign-in and stores the
		long-lived token it makes on that account only; threads on the account use it read-only.
	</p>
	{#if data.accounts.length === 0}<p>No Claude accounts are configured.</p>{/if}
	<ul class="grid gap-6">
		{#each data.accounts as account (account.accountId)}
			<li class="border-base-300 grid gap-3 border-t pt-6" data-account={account.accountId}>
				<div class="flex flex-wrap items-baseline justify-between gap-2">
					<h2 class="font-medium">{account.label}</h2>
					<span class="text-sm" role="status" data-connected={account.connected}>
						{account.connected
							? `Connected${account.method ? ` (${account.method})` : ""}${expiry(account.expiresAt)}`
							: "Not connected"}
					</span>
				</div>
				{#if account.email}<p class="text-sm">{account.email}</p>{/if}
				{#if account.loginUrl}
					<ol class="grid list-decimal gap-2 pl-5 text-sm">
						<li>
							<a class="link break-all" href={account.loginUrl} target="_blank" rel="noreferrer"
								>Sign in on claude.ai</a
							>{account.email ? ` as ${account.email}` : ""}.
						</li>
						<li>Copy the whole code claude.ai shows, including the # in the middle.</li>
					</ol>
					<form
						class="flex flex-wrap gap-2"
						onsubmit={(event) => {
							event.preventDefault();

							void run(account.accountId, () =>
								completeAccountLogin({
									accountId: account.accountId,
									code: codes[account.accountId] ?? "",
								}).then(() => {
									codes[account.accountId] = "";
								}),
							);
						}}
					>
						<input
							class="input min-w-0 flex-1"
							aria-label="Code from claude.ai"
							autocomplete="off"
							required
							bind:value={codes[account.accountId]}
						/>
						<button class="btn btn-primary" disabled={busy !== ""}>
							{busy === account.accountId ? "Connecting…" : "Connect"}
						</button>
					</form>
				{/if}
				<div class="flex flex-wrap gap-2">
					<button
						class="btn"
						class:btn-primary={!account.connected && !account.loginUrl}
						disabled={busy !== ""}
						onclick={() =>
							void run(account.accountId, () =>
								beginAccountLogin({ accountId: account.accountId }),
							)}
					>
						{account.loginUrl ? "Start over" : account.connected ? "Reconnect" : "Connect"}
					</button>
					{#if account.connected}
						<button
							class="btn btn-ghost"
							disabled={busy !== ""}
							onclick={() =>
								void run(account.accountId, () =>
									disconnectAccount({ accountId: account.accountId }),
								)}>Disconnect</button
						>
					{/if}
				</div>
				{#if error?.accountId === account.accountId}
					<p class="text-error break-words" role="alert">{error.message}</p>
				{/if}
			</li>
		{/each}
	</ul>
</main>
