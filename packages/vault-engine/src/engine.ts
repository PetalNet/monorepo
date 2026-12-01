import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Clock, Context, Effect, Layer, Schema } from "effect";
import type { Scope } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { SecretFound, TierUnreadable, WriteRejected } from "./errors.ts";
import { NoteError, kinds, notePath, parse, placeOf, render } from "./notes.ts";
import { VaultPrincipal } from "./principal.ts";
import { Claim, Run, Source, Topic, tiers } from "./schema.ts";
import type { Link, Tier } from "./schema.ts";
import { secretRules } from "./secrets.ts";
import { Repo } from "./store.ts";

/** One tier as readers see it: every record whole, keyed by its own ID. */
export interface TierState {
	readonly claims: Record<string, Claim>;
	readonly sources: Record<string, Source>;
	readonly topics: Record<string, Topic>;
	readonly runs: Record<string, Run>;
}

interface Retirement {
	readonly status: "superseded" | "retracted";
	readonly supersededBy?: string;
	readonly reason?: string;
	readonly at: string;
}

export type SourceRetirement =
	| { readonly status: "replaced"; readonly replacedBy: string; readonly reason: string }
	| { readonly status: "retracted"; readonly reason: string };

export type NewClaim = Pick<Claim, "text" | "topic" | "heading" | "links" | "sourceType"> &
	Partial<Pick<Claim, "verdict" | "run">>;

export type NewSource = Omit<Source, "agent" | "owner" | "status" | "replacedBy" | "reason">;

export interface Located {
	readonly tier: Tier;
	readonly kind: "claims" | "sources";
}

/** Every tier at one moment, with lookups across them. */
export interface VaultView {
	readonly tiers: Readonly<Record<Tier, TierState>>;
	/** Which tier holds a claim or source. */
	readonly locate: (id: string) => Located | undefined;
	readonly source: (id: string) => Source | undefined;
}

export interface ChangeRecord {
	/** The writing agent and its host, as `agent@host`. */
	readonly agent: string;
	/** Seconds since the epoch. */
	readonly timestamp: number;
	readonly message: string;
	/** The git commit that holds the change. */
	readonly commit: string;
}

/** One write on one tier. Each method stages a checked record; the transaction commits them all. */
export interface Tx extends VaultView {
	readonly tier: Tier;
	/** The write time, as an ISO string. */
	readonly now: string;
	/** This tier as staged so far. */
	readonly state: TierState;
	readonly addClaim: (input: NewClaim) => Effect.Effect<Claim, WriteRejected | SecretFound>;
	/** Claims are never edited: the old claim stays, marked superseded, and the new one links back. */
	readonly replaceClaim: (
		id: string,
		input: NewClaim,
	) => Effect.Effect<Claim, WriteRejected | SecretFound>;
	readonly retractClaim: (
		id: string,
		reason: string,
	) => Effect.Effect<Claim, WriteRejected | SecretFound>;
	/** A passage is what a claim was checked against, so its text never changes once written. */
	readonly putSource: (input: NewSource) => Effect.Effect<Source, WriteRejected | SecretFound>;
	/**
	 * Adds a quoted passage and returns its ID: a hash of the text, so two replicas quoting the same
	 * source never hand different passages the same ID.
	 */
	readonly addPassage: (
		source: string,
		text: string,
		heading?: string,
	) => Effect.Effect<string, WriteRejected | SecretFound>;
	readonly setSourceStatus: (
		id: string,
		change: SourceRetirement,
	) => Effect.Effect<Source, WriteRejected | SecretFound>;
	/** Flags every active claim in this tier that cites a retired source; returns the new flags. */
	readonly flagDependents: Effect.Effect<string[], WriteRejected | SecretFound>;
	readonly putTopic: (input: Topic) => Effect.Effect<Topic, WriteRejected | SecretFound>;
	readonly putRun: (
		input: Omit<Run, "agent" | "date"> & Partial<Pick<Run, "date">>,
	) => Effect.Effect<Run, WriteRejected | SecretFound>;
}

export type VaultError = PlatformError | TierUnreadable;

export interface VaultShape {
	readonly root: string;
	/** The writing agent. Each agent on each host commits as `agent@host`. */
	readonly agent: string;
	/** The git repo that holds every tier's notes. */
	readonly repo: string;
	readonly view: Effect.Effect<VaultView, VaultError>;
	/** Holds the vault's write lock for the scope, for writes outside the repo (transcripts). */
	readonly lock: Effect.Effect<void, WriteRejected | PlatformError, Scope.Scope>;
	/**
	 * Runs one write under the vault's lock. It commits only if every operation passed its checks, no
	 * claim was lost or rewritten, and the repo is still at the commit the write started from.
	 */
	readonly transact: <A, E, R>(
		tier: Tier,
		message: string,
		body: (tx: Tx) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | WriteRejected | SecretFound | VaultError, R>;
	/** Marks a source replaced or retracted and flags every claim, in any tier, that cites it. */
	readonly retireSource: (
		id: string,
		change: SourceRetirement,
	) => Effect.Effect<string[], WriteRejected | SecretFound | VaultError>;
	/** Flags, in every tier, the active claims that cite a retired source. */
	readonly reconcile: (
		reason: string,
	) => Effect.Effect<string[], WriteRejected | SecretFound | VaultError>;
	/** The op log: who wrote what and when, oldest first. */
	readonly history: (tier: Tier) => Effect.Effect<ChangeRecord[], VaultError>;
	/**
	 * Time travel: the tier at the last commit dated at or before `when`. A commit is never dated
	 * earlier than its parent, so that commit is a consistent version even when a host's clock runs
	 * behind.
	 */
	readonly at: (tier: Tier, when: Date) => Effect.Effect<TierState, VaultError>;
}

export interface VaultConfig {
	readonly root: string;
	readonly agent: string;
	/** Names this host in the commit author; defaults to the hostname. */
	readonly host?: string;
}

const reject = (message: string) => new WriteRejected({ message });
const isClaimId = (id: string) => id.startsWith("c-");
const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Every string in a value, keys included, as written: JSON escaping would hide token boundaries. */
export function strings(value: unknown): string[] {
	if (typeof value === "string") {
		return [value];
	}

	if (Array.isArray(value)) {
		return value.flatMap((item) => strings(item));
	}

	if (typeof value === "object" && value !== null) {
		return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
	}

	return [];
}

const refuseSecrets = (value: unknown, where: string) => {
	const rules = secretRules(strings(value));

	return rules.length === 0 ? Effect.void : Effect.fail(new SecretFound({ rules, where }));
};

const checked = <A>(schema: Schema.Decoder<A>, value: unknown) =>
	// Strict: a record key the schema does not know, even one a record schema would drop, is refused.
	Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
		Effect.mapError((error) => reject(error.message)),
	);

// A shared-tier record must not point into a private tier: a shared note would name it.
const mayLink = (from: Tier, to: Tier) => to === from || to === "shared";

function makeView(states: Readonly<Record<Tier, TierState>>): VaultView {
	const locate = (id: string): Located | undefined => {
		const kind = isClaimId(id) ? "claims" : "sources";
		const tier = tiers.find((each) => id in states[each][kind]);

		return tier === undefined ? undefined : { tier, kind };
	};

	return {
		tiers: states,
		locate,
		source: (id) => {
			const found = locate(id);

			return found?.kind === "sources" ? states[found.tier].sources[id] : undefined;
		},
	};
}

/** The sources a claim cites that have been replaced or retracted, in ID order. */
const retiredSources = (view: VaultView, claim: Claim) =>
	[
		...new Set(
			claim.links
				.filter((link) => {
					const source = view.source(link.target);

					return source !== undefined && source.status !== "active";
				})
				.map((link) => link.target),
		),
	].toSorted();

/** What a source keeps when it is put again: its retirement and the headings of its passages. */
const stored = (source: Source | undefined) => ({
	status: source?.status ?? "active",
	...(source?.notePath === undefined ? {} : { notePath: source.notePath }),
	...(source?.replacedBy === undefined ? {} : { replacedBy: source.replacedBy }),
	...(source?.reason === undefined ? {} : { reason: source.reason }),
	...(source?.headings === undefined ? {} : { headings: source.headings }),
});

/** The part of a claim that never changes after it is written. */
const fixed = ({
	status: _s,
	supersededBy: _b,
	reason: _r,
	stale: _f,
	updated: _u,
	owner: _owner,
	...rest
}: Claim) => JSON.stringify(Object.entries(rest).toSorted(([a], [b]) => a.localeCompare(b)));

function makeTx(
	tier: Tier,
	committed: Readonly<Record<Tier, TierState>>,
	agent: string,
	localAdmin: boolean,
	now: string,
	/** Collects `kind/id` of every record this write sets. */
	dirty: Set<string>,
	/** Whether the memory checkout holds the note a `memory/<name>` link names. */
	hasMemory: (ref: string) => boolean,
): Tx {
	const base = committed[tier];
	const state = {
		claims: { ...base.claims },
		sources: { ...base.sources },
		topics: { ...base.topics },
		runs: { ...base.runs },
	};
	const view = makeView({ ...committed, [tier]: state });

	/**
	 * The one way a transaction writes: the record is checked against its schema, then staged for
	 * later reads in this write and for the commit, which writes its note. Secrets are caught at
	 * commit, where every note the write changes is scanned.
	 */
	const write = Effect.fnUntraced(function* <
		A extends { readonly id: string; readonly owner?: string },
	>(kind: keyof TierState, schema: Schema.Decoder<A>, record: unknown) {
		const input = yield* checked(schema, record);
		const prior = state[kind][input.id];
		const owner = prior?.owner ?? (prior && "agent" in prior ? prior.agent : undefined);

		if (
			(prior && (owner === undefined ? !localAdmin : owner !== agent)) ||
			(input.owner !== undefined && input.owner !== agent)
		) {
			return yield* reject("Only the record owner may change it");
		}

		const valid = { ...input, owner: agent };

		(state[kind] as Record<string, unknown>)[valid.id] = valid;
		dirty.add(`${kind}/${valid.id}`);

		return valid;
	});

	const claim = (id: string) => {
		const found = state.claims[id];

		return found
			? Effect.succeed(found)
			: Effect.fail(reject(`Claim ${id} is not in the ${tier} tier`));
	};

	const source = (id: string) => {
		const found = state.sources[id];

		return found
			? Effect.succeed(found)
			: Effect.fail(reject(`Source ${id} is not in the ${tier} tier`));
	};

	const checkLinks = Effect.fnUntraced(function* (links: readonly Link[]) {
		for (const link of links) {
			// A memory note is read in place, not a record: agent memory, linked whole as evidence.
			if (link.target.startsWith("memory/")) {
				if (tier !== "agent") {
					return yield* reject(`A ${tier} claim cannot link to ${link.target} in agent memory`);
				}

				if (link.rel === "replaces" || link.passage !== undefined) {
					return yield* reject(`${link.target} is linked whole, as a source:: or evidence`);
				}

				if (!hasMemory(link.target)) {
					return yield* reject(`Memory note ${link.target} is not in the memory checkout`);
				}

				continue;
			}

			const found = view.locate(link.target);

			if (!found) {
				return yield* reject(`Link target ${link.target} is not in the vault`);
			}

			if (!mayLink(tier, found.tier)) {
				return yield* reject(
					`A ${tier} claim cannot link to ${link.target} in the ${found.tier} tier`,
				);
			}

			if (link.rel === "replaces" && found.kind !== "claims") {
				return yield* reject("replaces:: must point at a claim");
			}

			if (
				link.passage !== undefined &&
				!(link.passage in (view.source(link.target)?.passages ?? {}))
			) {
				return yield* reject(`Passage ${link.target}#^${link.passage} does not exist`);
			}
		}
	});

	/** A claim is retired once: superseded or retracted, never both, never twice. */
	const retire = Effect.fnUntraced(function* (id: string, change: Retirement) {
		const { at, ...fields } = change;
		const current = yield* claim(id);

		if (current.status !== "active") {
			return yield* reject(`Claim ${id} is already ${current.status}`);
		}

		yield* write("claims", Claim, { ...current, ...fields, updated: at });
	});

	const flag = Effect.fnUntraced(function* (current: Claim, sources: readonly string[]) {
		const stale = { since: current.stale?.since ?? now, sources };

		yield* write("claims", Claim, { ...current, stale, updated: now });
	});

	const newClaimId = () => {
		for (;;) {
			const id = `c-${BigInt(`0x${randomBytes(8).toString("hex")}`)
				.toString(36)
				.padStart(8, "0")
				.slice(-8)}`;

			if (!view.locate(id)) {
				return id;
			}
		}
	};

	const addClaim = Effect.fnUntraced(function* (input: NewClaim) {
		if (!(input.topic in state.topics)) {
			return yield* reject(`Topic ${input.topic} is not in the ${tier} tier`);
		}

		yield* checkLinks(input.links);

		const core = { ...input, id: newClaimId(), created: now, agent };
		const added = yield* write("claims", Claim, { ...core, status: "active", updated: now });

		for (const link of input.links) {
			if (link.rel === "replaces") {
				yield* retire(link.target, { status: "superseded", supersededBy: added.id, at: now });
			}
		}

		const retired = retiredSources(view, added);

		if (retired.length > 0) {
			yield* flag(added, retired);
		}

		return yield* claim(added.id);
	});

	const passage = Effect.fnUntraced(function* (
		current: Source,
		id: string,
		text: string,
		heading: string | undefined,
	) {
		if (current.passages[id] === text) {
			return;
		}

		yield* write("sources", Source, {
			...current,
			passages: { ...current.passages, [id]: text },
			...(heading === undefined ? {} : { headings: { ...current.headings, [id]: heading } }),
		});
	});

	return {
		...view,
		tier,
		now,
		state,
		addClaim,
		replaceClaim: (id, input) =>
			claim(id).pipe(
				Effect.andThen(
					addClaim({
						...input,
						links: [
							...input.links.filter((link) => !(link.rel === "replaces" && link.target === id)),
							{ rel: "replaces", target: id },
						],
					}),
				),
			),
		retractClaim: (id, reason) =>
			retire(id, { status: "retracted", reason, at: now }).pipe(Effect.andThen(claim(id))),
		putSource: Effect.fnUntraced(function* (input: NewSource) {
			// Scanned and checked whole before any part is written, so a refused source leaves nothing
			// behind even when the caller carries on with the transaction, as migration does.
			yield* refuseSecrets(input, `${tier}/sources/${input.id}`);

			if (input.kind === "transcript") {
				return yield* reject("Transcripts go to the transcript store, never into the repo");
			}

			const home = view.locate(input.id);

			if (home !== undefined && home.tier !== tier) {
				return yield* reject(`Source ${input.id} is in the ${home.tier} tier already`);
			}

			const existing = state.sources[input.id];
			const { passages, headings, ...core } = input;

			for (const [id, text] of Object.entries(passages)) {
				if (existing !== undefined && id in existing.passages && existing.passages[id] !== text) {
					return yield* reject(`Passage ${input.id}#^${id} already holds different text`);
				}
			}

			// The record is replaced whole, as given; only what the source has gathered since it was
			// first put (its passages and any retirement) carries over.
			const kept = {
				...stored(existing),
				agent: existing?.agent ?? agent,
			};
			const record = { ...core, ...kept, passages: existing?.passages ?? {} };

			yield* checked(Source, {
				...record,
				passages: { ...existing?.passages, ...passages },
				headings: { ...existing?.headings, ...headings },
			});

			yield* write("sources", Source, record);

			for (const [id, text] of Object.entries(passages)) {
				yield* passage(yield* source(input.id), id, text, headings?.[id]);
			}

			return yield* source(input.id);
		}),
		addPassage: Effect.fnUntraced(function* (sourceId: string, text: string, heading?: string) {
			const current = yield* source(sourceId);
			const existing = Object.entries(current.passages).find(([, value]) => value === text);

			if (existing) {
				return existing[0];
			}

			const id = `p-${hash(text).slice(0, 10)}`;

			yield* passage(current, id, text, heading);

			return id;
		}),
		setSourceStatus: Effect.fnUntraced(function* (id: string, change: SourceRetirement) {
			const { status: _status, replacedBy: _by, reason: _reason, ...current } = yield* source(id);

			yield* write("sources", Source, { ...current, ...change });

			return yield* source(id);
		}),
		flagDependents: Effect.gen(function* () {
			const flagged: string[] = [];

			for (const current of Object.values(state.claims)) {
				if ((current.owner ?? current.agent) !== agent) {
					continue;
				}

				const retired = retiredSources(view, current);
				const known = current.stale?.sources ?? [];

				if (current.status === "active" && retired.some((id) => !known.includes(id))) {
					yield* flag(current, [...new Set([...known, ...retired])].toSorted());
					flagged.push(current.id);
				}
			}

			return flagged;
		}),
		putTopic: Effect.fnUntraced(function* (input: Topic) {
			return yield* write("topics", Topic, input);
		}),
		putRun: Effect.fnUntraced(function* (
			input: Omit<Run, "agent" | "date"> & Partial<Pick<Run, "date">>,
		) {
			const run = { date: now, ...input, agent };

			return yield* write("runs", Run, run);
		}),
	};
}

/**
 * The backstop on every commit: whatever the operations did, every claim that existed is still
 * there with the same core, none came back to life, and no new claim ID is held by another tier.
 */
function lostOrDuplicated(
	tier: Tier,
	before: TierState,
	after: TierState,
	committed: Readonly<Record<Tier, TierState>>,
) {
	for (const [id, old] of Object.entries(before.claims)) {
		const now = after.claims[id];

		if (!now) {
			return `Write would lose claim ${id}`;
		}

		if (fixed(now) !== fixed(old)) {
			return `Write would rewrite claim ${id}; replace it instead`;
		}

		if (
			old.status !== "active" &&
			(now.status !== old.status ||
				now.supersededBy !== old.supersededBy ||
				now.reason !== old.reason)
		) {
			return `Write would change ${old.status} claim ${id}`;
		}
	}

	const taken = Object.keys(after.claims).find(
		(id) =>
			!(id in before.claims) &&
			tiers.some((other) => other !== tier && id in committed[other].claims),
	);

	return taken === undefined ? undefined : `Write would duplicate claim ${taken}`;
}

/**
 * Every ID a record in this tier holds must name a record that exists, in this tier or in shared:
 * claim links, a source's replacement and the sources it cites, a topic's hub, and a run's lists.
 */
function danglingOrPrivate(tier: Tier, view: VaultView) {
	const state = view.tiers[tier];
	const reachable = (id: string) => {
		// Memory notes come and go with janet-memory master; a link is checked when it is written.
		if (id.startsWith("memory/")) {
			return tier === "agent";
		}

		const found = id.startsWith("t-")
			? id in state.topics
				? tier
				: undefined
			: view.locate(id)?.tier;

		return found !== undefined && mayLink(tier, found);
	};

	const refs = [
		...Object.values(state.claims).flatMap((claim) => [
			...claim.links.map((link) => link.target),
			...(claim.supersededBy === undefined ? [] : [claim.supersededBy]),
		]),
		...Object.values(state.sources).flatMap((source) => [
			...(source.replacedBy === undefined ? [] : [source.replacedBy]),
			// A cited URL is not an ID; only cited vault sources are references.
			...(source.cites ?? []).filter((cited) => /^(?:src|doc)-/.test(cited)),
		]),
		...Object.values(state.topics).flatMap((topic) => (topic.hub === undefined ? [] : [topic.hub])),
		...Object.values(state.runs).flatMap((run) => [
			...run.topics,
			...run.answer,
			...run.created,
			...run.updated,
			...run.reused,
			...run.stale,
			...(run.rechecks ?? []).flatMap((check) => [check.topic, check.source]),
		]),
	];
	const bad = refs.find((id) => !reachable(id));

	return bad === undefined
		? undefined
		: `A ${tier} record refers to ${bad}, which is not in ${tier === "shared" ? "the shared tier" : `the ${tier} or shared tier`}`;
}

const emptyState = (): TierState => ({ claims: {}, sources: {}, topics: {}, runs: {} });

/** Every tier's records, parsed from the notes of one commit. */
function readStates(notes: ReadonlyMap<string, string>) {
	const states: Record<Tier, TierState> = {
		shared: emptyState(),
		personal: emptyState(),
		agent: emptyState(),
	};

	for (const [relative, text] of notes) {
		const place = placeOf(relative);

		if (place === undefined || !(tiers as readonly string[]).includes(place.tier)) {
			continue;
		}

		const state = states[place.tier as Tier];

		try {
			(state[place.kind] as Record<string, unknown>)[place.id] = parse[place.kind](place.id, text);
		} catch (error) {
			throw new TierUnreadable({
				tier: place.tier,
				reason: `${relative}: ${error instanceof NoteError ? error.message : String(error)}`,
			});
		}
	}

	return states;
}

interface Loaded {
	/** The commit the states were read from, or "new" when the repo has none yet. */
	readonly head: string;
	readonly states: Readonly<Record<Tier, TierState>>;
}

const makeVault = Effect.fnUntraced(function* (config: VaultConfig) {
	const repo = yield* Repo;
	let cache: Loaded | undefined;

	const statesAt = (commit: string) =>
		Effect.flatMap(repo.read(commit), (notes) =>
			Effect.try({
				try: () => readStates(notes),
				catch: (cause) =>
					Schema.is(TierUnreadable)(cause)
						? cause
						: new TierUnreadable({ tier: "repo", reason: String(cause) }),
			}),
		);

	/** The head is read once, and the states come from that commit, so they are one version. */
	const loadAll = Effect.gen(function* () {
		const head = yield* repo.head;

		// A vault still on Loro reads as empty here, and its first write would rebuild the index
		// empty: refuse it until `vault import-loro` has run. Goes with import-loro.
		if (
			head === "new" &&
			tiers.some((tier) => existsSync(path.join(config.root, "docs", `${tier}.loro`)))
		) {
			return yield* new TierUnreadable({
				tier: "repo",
				reason: `${config.root} still holds Loro tier files; import them with \`vault import-loro\` first`,
			});
		}

		if (cache?.head !== head) {
			cache = { head, states: yield* statesAt(head) };
		}

		return cache;
	});

	const commit = Effect.fnUntraced(function* (
		tier: Tier,
		base: Loaded,
		after: TierState,
		dirty: ReadonlySet<string>,
		message: string,
		seconds: number,
		agent: string,
	) {
		const notes = new Map<string, string>();
		const records: unknown[] = [];

		for (const key of dirty) {
			const [kind = "", id = ""] = key.split("/");
			const each = kinds.find((name) => name === kind);
			const record = each === undefined ? undefined : after[each][id];

			if (each !== undefined && record !== undefined) {
				records.push(record);

				notes.set(
					notePath(tier, each, id),
					(render[each] as (value: typeof record) => string)(record),
				);
			}
		}

		// Everything this write adds to the repo's history, commit message included: a note once
		// committed stays in history, so every changed note is scanned whole before it is. The
		// records are scanned as written too, since a note's JSON escaping can split a token.
		yield* refuseSecrets([message, ...notes.values(), ...strings(records)], `${tier} tier`);

		const problem =
			lostOrDuplicated(tier, base.states[tier], after, base.states) ??
			danglingOrPrivate(tier, makeView({ ...base.states, [tier]: after }));

		if (problem !== undefined) {
			return yield* reject(problem);
		}

		yield* repo.commit({
			stamp: base.head,
			notes,
			message,
			author: `${agent}@${config.host ?? os.hostname()}`,
			seconds,
		});

		cache = undefined;
	});

	const transact: VaultShape["transact"] = (tier, message, body) =>
		Effect.scoped(
			Effect.gen(function* () {
				const principal = yield* VaultPrincipal;

				if (principal && !principal.tiers.includes(tier)) {
					return yield* reject("Tier is not accessible");
				}

				const agent = principal?.agent ?? config.agent;

				yield* repo.lock;
				yield* repo.pull;

				const base = yield* loadAll;
				const millis = yield* Clock.currentTimeMillis;
				const dirty = new Set<string>();
				const tx = makeTx(
					tier,
					base.states,
					agent,
					principal === undefined || principal.adoptUnowned === true,
					new Date(millis).toISOString(),
					dirty,
					(ref) => existsSync(path.join(repo.dir, `${ref}.md`)),
				);
				const result = yield* body(tx);

				yield* commit(tier, base, tx.state, dirty, message, Math.floor(millis / 1000), agent);

				return result;
			}),
		);

	const reconcile = Effect.fnUntraced(function* (reason: string) {
		const flagged: string[] = [];
		const principal = yield* VaultPrincipal;

		for (const tier of principal?.tiers ?? tiers) {
			const view = makeView((yield* loadAll).states);
			const pending = Object.values(view.tiers[tier].claims).some(
				(claim) =>
					(claim.owner ?? claim.agent) === (principal?.agent ?? config.agent) &&
					claim.status === "active" &&
					retiredSources(view, claim).some((id) => claim.stale?.sources.includes(id) !== true),
			);

			if (pending) {
				flagged.push(...(yield* transact(tier, reason, (tx) => tx.flagDependents)));
			}
		}

		return flagged;
	});

	return {
		root: config.root,
		agent: config.agent,
		repo: repo.dir,
		view: Effect.map(loadAll, ({ states }) => makeView(states)),
		lock: repo.lock,
		transact,
		reconcile,
		retireSource: Effect.fnUntraced(function* (id: string, change: SourceRetirement) {
			const view = makeView((yield* loadAll).states);
			const found = view.locate(id);

			if (found?.kind !== "sources") {
				return yield* reject(`Source ${id} is not in the vault`);
			}

			if (change.status === "replaced" && !view.source(change.replacedBy)) {
				return yield* reject(`Replacement source ${change.replacedBy} is not in the vault`);
			}

			const here = yield* transact(found.tier, `${change.status} source ${id}`, (tx) =>
				tx.setSourceStatus(id, change).pipe(Effect.andThen(tx.flagDependents)),
			);

			// A crash here leaves other tiers unflagged; the next retire or reconcile finishes the job.
			return [...here, ...(yield* reconcile(`${change.status} source ${id}`))];
		}),
		history: (tier) =>
			Effect.map(repo.log(tier), (commits) =>
				commits.map((each): ChangeRecord => ({
					agent: each.author,
					timestamp: each.timestamp,
					message: each.message,
					commit: each.commit,
				})),
			),
		at: (tier, when) =>
			Effect.gen(function* () {
				const cutoff = Math.floor(when.getTime() / 1000);
				const last = (yield* repo.log()).findLast((each) => each.timestamp <= cutoff);

				return last === undefined ? emptyState() : (yield* statesAt(last.commit))[tier];
			}),
	} satisfies VaultShape;
});

export class Vault extends Context.Service<Vault, VaultShape>()("vault-engine/Vault") {
	static readonly make = makeVault;
	static readonly layer = (config: VaultConfig) =>
		Layer.effect(Vault, makeVault(config)).pipe(
			Layer.provide(Repo.layer(config.root, config.host)),
		);
}
