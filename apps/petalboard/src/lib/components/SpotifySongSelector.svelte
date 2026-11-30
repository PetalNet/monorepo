<script lang="ts">
	import type { SpotifyTrack } from "#lib/server/spotify.ts";

	interface Props {
		value?: string;
		name: string;
		required?: boolean;
		eventCode?: string; // Optional: for guest RSVP, uses host's token
		limit?: number | null;
	}

	let { value = "", name, required = false, eventCode, limit = null }: Props = $props();

	let searchQuery = $state("");
	let searchResults = $state<SpotifyTrack[]>([]);
	let isSearching = $state(false);
	let searchError = $state<string | null>(null);
	let selectedTracks = $state<SpotifyTrack[]>([]);
	let searchTimeout: ReturnType<typeof setTimeout> | null = null;
	let showResults = $state(false);
	let lastValue = $state<string | null>(null);

	const limitReached = $derived(
		limit !== null && limit !== undefined && selectedTracks.length >= limit,
	);

	function parseValue(raw: string | null | undefined) {
		if (!raw) {
			selectedTracks = [];

			return;
		}

		try {
			const parsed = JSON.parse(raw);

			if (Array.isArray(parsed)) {
				selectedTracks = parsed;
			} else if (parsed && typeof parsed === "object") {
				selectedTracks = [parsed as SpotifyTrack];
			}
		} catch (error) {
			console.warn("Failed to parse Spotify selection", error);
		}
	}

	// Parse existing value if provided or updated from parent form
	$effect(() => {
		if (value !== lastValue) {
			const next = value ?? "";

			parseValue(next);
			lastValue = next;
		}
	});

	async function handleSearch() {
		if (!searchQuery.trim() || searchQuery.length < 2) {
			searchResults = [];

			return;
		}

		isSearching = true;
		searchError = null;
		showResults = true;

		try {
			const url = eventCode
				? `/api/spotify/search?q=${encodeURIComponent(searchQuery)}&eventCode=${encodeURIComponent(eventCode)}`
				: `/api/spotify/search?q=${encodeURIComponent(searchQuery)}`;

			const response = await fetch(url);

			if (response.ok) {
				const data = await response.json();

				searchResults = data.tracks.items;
			} else {
				searchResults = [];

				searchError =
					response.status === 429 ? "Too many searches. Try again in a few minutes." : null;
			}
		} catch (error) {
			console.error("Search error:", error);
			searchResults = [];
		} finally {
			isSearching = false;
		}
	}

	function debounceSearch(query: string) {
		if (searchTimeout) {
			clearTimeout(searchTimeout);
		}

		searchTimeout = setTimeout(() => {
			handleSearch();
		}, 300);
	}

	function selectTrack(track: SpotifyTrack) {
		if (limitReached) {
			return;
		}

		if (!selectedTracks.some((selected) => selected.id === track.id)) {
			selectedTracks = [...selectedTracks, track];
		}

		showResults = false;
		searchQuery = "";
		searchResults = [];
	}

	// The playlist is rebuilt from the saved RSVPs, so dropping a track only changes this answer.
	function removeTrack(trackId: string) {
		selectedTracks = selectedTracks.filter((track) => track.id !== trackId);
	}

	function handleInputChange(event: Event) {
		const target = event.target as HTMLInputElement;

		searchQuery = target.value;
		debounceSearch(target.value);
	}
</script>

<div class="space-y-3">
	<!-- Hidden input with JSON value -->
	<input
		type="hidden"
		{name}
		value={selectedTracks.length > 0 ? JSON.stringify(selectedTracks) : ""}
		{required}
	/>

	{#if selectedTracks.length > 0}
		<div class="space-y-3">
			{#each selectedTracks as track (track.id)}
				<div class="to-accent-50/30 from-primary-50 rounded-xl bg-linear-to-br p-4">
					<div class="flex items-start gap-4">
						{#if track.album.images[0]}
							<img
								src={track.album.images[2]?.url || track.album.images[0].url}
								alt={track.album.name}
								class="h-16 w-16 shrink-0 rounded-lg object-cover shadow-md"
								loading="lazy"
								decoding="async"
								width="64"
								height="64"
							/>
						{/if}
						<div class="min-w-0 flex-1 py-1">
							<h4 class="text-dark-900 truncate text-sm font-semibold">{track.name}</h4>
							<p class="text-dark-700/70 truncate text-xs">
								{track.artists.map((artist) => artist.name).join(", ")}
							</p>
						</div>
						<button
							type="button"
							onclick={() => removeTrack(track.id)}
							class="shrink-0 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-100"
						>
							Remove
						</button>
					</div>
				</div>
			{/each}
		</div>
	{/if}

	<div class="space-y-2">
		<div class="relative">
			<input
				type="text"
				class="input-field"
				maxlength="100"
				placeholder={limit
					? `Search for a song... (${selectedTracks.length}/${limit})`
					: "Search for a song..."}
				value={searchQuery}
				oninput={handleInputChange}
				onkeydown={(event) => {
					if (event.key === "Escape" && showResults) {
						event.preventDefault();
						showResults = false;
					}
				}}
				onfocus={() => {
					if (searchResults.length > 0) {
						showResults = true;
					}
				}}
				disabled={limitReached}
			/>

			{#if isSearching}
				<div class="absolute top-1/2 right-3 -translate-y-1/2">
					<div
						class="border-primary-600 h-5 w-5 animate-spin rounded-full border-2 border-t-transparent"
					></div>
				</div>
			{/if}

			<!-- Search Results Dropdown -->
			{#if showResults && searchResults.length > 0}
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					class="fixed inset-0 z-10"
					onclick={() => {
						showResults = false;
					}}
				></div>
				<div
					class="absolute z-20 mt-2 max-h-96 w-full overflow-y-auto rounded-xl bg-white shadow-2xl"
				>
					{#each searchResults as track (track.id)}
						<button
							type="button"
							class="hover:bg-primary-50 flex w-full items-center gap-3 p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60"
							onclick={() => selectTrack(track)}
							disabled={limitReached &&
								!selectedTracks.some((selected) => selected.id === track.id)}
						>
							{#if track.album.images[2]}
								<img
									src={track.album.images[2].url}
									alt={track.album.name}
									class="h-12 w-12 rounded-sm shadow-xs"
									loading="lazy"
									decoding="async"
									width="48"
									height="48"
								/>
							{/if}
							<div class="min-w-0 flex-1">
								<div class="text-dark-900 truncate font-medium">{track.name}</div>
								<div class="text-dark-700/70 truncate text-sm">
									{track.artists.map((artist) => artist.name).join(", ")}
								</div>
								<div class="text-dark-700/50 truncate text-xs">{track.album.name}</div>
							</div>
							<div class="text-2xl">
								{selectedTracks.some((selected) => selected.id === track.id) ? "✅" : "🎵"}
							</div>
						</button>
					{/each}
				</div>
			{/if}

			{#if showResults && searchQuery && searchResults.length === 0 && !isSearching}
				<div
					class="absolute z-20 mt-2 w-full rounded-xl bg-white p-4 text-center text-gray-500 shadow-2xl"
				>
					{searchError ?? "No songs found"}
				</div>
			{/if}
		</div>

		{#if limitReached}
			<p class="text-primary-700 text-xs font-medium">
				You've reached the maximum of {limit} song{limit === 1 ? "" : "s"}.
			</p>
		{:else if limit}
			<p class="text-xs text-gray-600">
				{limit - selectedTracks.length} song{limit - selectedTracks.length === 1 ? "" : "s"} remaining.
			</p>
		{:else}
			<p class="text-xs text-gray-600">Add as many songs as you like.</p>
		{/if}
	</div>
</div>
