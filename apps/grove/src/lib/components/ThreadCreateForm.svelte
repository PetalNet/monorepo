<script lang="ts">
	import { createCommandSubmission } from "#lib/projects/command-submission.ts";
	import { createThread, listEngineAccounts } from "#lib/threads.remote.ts";

	import ConsoleField from "./ConsoleField.svelte";
	import ConsoleMessage from "./ConsoleMessage.svelte";

	const form = createThread;
	// The thread ID doubles as the idempotency key: a resubmitted start returns the same thread.
	const command = createCommandSubmission();
	const accounts = $derived(await listEngineAccounts());
	let error = $state("");
</script>

<form
	class="grid gap-4"
	{@attach command.attach(form.fields.threadId.as("hidden", command.id).name)}
	{...form.enhance(async ({ submit }) => {
		error = "";

		try {
			if (await submit()) {
				command.complete();
			}
		} catch (cause) {
			error = cause instanceof Error ? cause.message : "Could not start the thread. Try again.";
		}
	})}
	aria-busy={form.pending > 0}
>
	<input {...form.fields.threadId.as("hidden", command.id)} />
	<fieldset class="grid gap-4" disabled={form.pending > 0}>
		<ConsoleField label="Title" field={form.fields.title} maxlength={256} />
		<label class="fieldset min-w-0">
			<span class="fieldset-legend">Account</span>
			<select
				class="select bg-base-300 h-11 w-full"
				{...form.fields.accountId.as("select")}
				required
			>
				{#each accounts.accounts as account (account.accountId)}
					<option value={account.accountId}
						>{account.label} · {account.engine}, {account.billing === "plan"
							? "plan"
							: "API key"}</option
					>
				{/each}
			</select>
			{#if accounts.accounts.length === 0}<span class="text-sm"
					>No engine accounts are configured (GROVE_ENGINE_ACCOUNTS).</span
				>{/if}
		</label>
		<ConsoleField
			label="Model (optional)"
			field={form.fields.model}
			maxlength={128}
			required={false}
		/>
		<ConsoleField
			label="Repository URL (optional)"
			field={form.fields.repository}
			maxlength={512}
			required={false}
		/>
		<ConsoleField label="Prompt" field={form.fields.prompt} multiline maxlength={16000} />
		<div class="flex gap-4">
			<button class="btn btn-primary" disabled={accounts.accounts.length === 0}
				>{form.pending > 0 ? "Starting…" : "Start thread"}</button
			><a class="btn btn-ghost" href="/threads">Cancel</a>
		</div>
	</fieldset>
</form>
<ConsoleMessage message={error} error dismiss={() => (error = "")} />
