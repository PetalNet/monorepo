# Vault engine

`@petalnet/vault-engine` is the lab's knowledge store for agents. Markdown notes in a git repo are
the source of truth, and the repo opens as an Obsidian vault; the claim index is a read replica
rebuilt from it. [`@petalnet/vault-cite`](../vault-cite) is the evidence layer underneath: it saves the
artifacts that claims cite.

## Model

- A **claim** is one checkable statement on one line, with a generated permanent ID (`c-` plus
  eight characters). Claims are immutable: correcting one adds a new claim that `replaces` it, and
  the old one stays, marked superseded.
- A **source** is a saved vault-cite artifact (`capture`), a record of who said or observed
  something (`direct`), or a lab document copied in verbatim (`research`, `memory`, `gallery`,
  `context`). Sources carry **passages**, each with an ID a claim can point at.
- A **topic** is the note claims live in. A **run** is one research run: the root of the tree of
  claims and sources that run created, updated, reused or found stale.
- Claims link to evidence with typed links: `source`, `supports`, `contradicts`, `replaces`. Every
  claim carries a source type: `PRIMARY`, `DIRECT`, `DERIVED` or `GUESS`. Only a `GUESS` may have
  no source.

Every record is an Effect Schema (`src/schema.ts`), stored as one note named by its ID in its
sensitivity tier's folder (`shared`, `personal`, `agent`) of the repo at `<root>/notes`:

```text
<tier>/claims/c-xxxxxxxx.md   frontmatter (topic, heading, source type, status, …); the claim, then its links
<tier>/sources/src-….md       frontmatter (kind, title, url, captured, status, …); the passages
<tier>/topics/t-….md          frontmatter (title, hub, headings, shelf life); the summary
<tier>/runs/run-….md          frontmatter (question, date, topics, answer, …); the summary
```

A claim's links are lines such as `- supports:: [[src-0123456789abcdef0123#^p1]]`, and every ID a
record holds is a `[[wikilink]]`; titles are `aliases`, so Obsidian finds a note by name. Each
passage opens with a `%% passage {"id":…,"length":…} %%` comment and ends with its block ID, so its
text is taken by length and can never be read as structure. Frontmatter values are JSON, which YAML
reads too. Parsing a note gives back exactly the record it was written from, and a note with
anything else in it is refused. A `shared` record cannot link into another tier, and a source ID
lives in one tier only.

## Write path

`Vault.transact(tier, message, body)` runs one write under the vault's write lock (one lock for all
tiers, since a write checks the others). The body gets a `Tx` whose methods are the only operations
there are: add, replace or retract a claim; put a source, topic or run; add a passage; retire a
source; flag dependents. Each operation checks its record strictly against its schema before
staging it. A source is checked whole, with all its passages, before any part is staged, and a
passage never changes once written.

At commit, every note the write changes, and the commit message, pass the secret scan
(`src/secrets.ts`, following the gitleaks rules): a note once committed stays in history, so a hit
refuses the whole write and names only the rule. The commit also confirms that every claim that
existed is still there with the same core, that a retired claim stays exactly as it was retired,
and that every ID a record in the tier holds (links, replacements, citations, hubs, run lists) names
a record in that tier or in `shared`. The notes are then committed, only if HEAD is still the commit
the write started from and the working tree holds nothing uncommitted; a write that changes nothing
makes no commit. When the repo has an `origin`, a write pulls first and pushes after.

Each write is one commit, authored `agent@host`, dated at the write (never earlier than its parent)
and carrying the write's message. `vault history <tier>` prints the commits that touched the tier;
`vault at <tier> <time>` prints the tier as it stood at the last commit dated at or before then.

Replacing or retracting a source flags every active claim that cites it, in every tier, and a claim
written later against a retired source is flagged when it is written. `vault reconcile` finishes a
retirement that was interrupted between tiers.

## Read path

`vault reindex` rebuilds `<root>/index.sqlite` from the notes and swaps it in with one rename. Each
claim is indexed with its topic title and heading as retrieval context, and stored with its sources
and their freshness. A source is `fresh` until it is older than its shelf life. Explicit source and topic
`shelfLifeDays` values take precedence, in that order. Otherwise a topic may be classified as
`rapidly-changing` (30 days), `evolving` (90 days), or `stable` (365 days). An unclassified topic
uses the existing 365-day default. These are conservative policy starting points, not evidence of
how often a particular source changes.

A `research_run` can record `rechecks: [{ "topic": "Topic title", "source": "src-…", "outcome":
"unchanged" | "changed" }]` only for checks actually performed. Each record stores the check time
and whole days since capture or the previous unchanged check. For a topic without an explicit
shelf life, replaying its checks shortens the policy to at most half a changed interval (minimum one
day), and lengthens it to an unchanged interval up to twice the starting policy. This is a policy
heuristic: a changed interval does not establish when the change occurred. The most recent unchanged
check of a source restarts its freshness clock for that topic; a changed check marks that source
stale until it is checked unchanged or replaced. Source retirement and claim replacement remain
explicit operations. `research_check` and recall expose the policy basis, correction and source
check so callers can distinguish observations from defaults. Standalone passages have no topic
context and use source overrides or the unclassified default. After upgrading, rebuild old indexes with `vault reindex`. `replaced` and `retracted` override age. Recall reads only this file and
the transcript index (below), as does any other reader such as a per-prompt recall hook.

## Agent surface

`src/api.ts` declares the agent operations with `@petalnet/effect-api`: `recall`, `remember`,
`research_check`, `research_run`, `source_add`, `source_retire` and `claim_retract`. `vault serve`
serves them over MCP (Streamable HTTP at `/mcp`, bound to `127.0.0.1:7411` by default). The CLI
runs the same operations, decoding its flags with each operation's input schema.

| Command                                                                     | Behavior                                                                           |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `recall <query> [--k N] [--passages] [--json]`                              | Claims matching the query, each with its sources and freshness.                    |
| `remember --topic T [--source REF] [--direct W --quote Q] <text>`           | Store one sourced claim; an unsaved reference is captured first.                   |
| `research-check <question>`                                                 | What the vault holds on a question, and which sources to re-check.                 |
| `research-run [file]`                                                       | Write a research run tree from JSON (a file or stdin); prints the run note.        |
| `source add\|replace\|retract`                                              | Capture a source through vault-cite; replace or retract one, flagging its claims.  |
| `claim retract <id> --reason R`                                             | Retract a claim. Its ID stays.                                                     |
| `reconcile`                                                                 | Flag claims whose sources were retired.                                            |
| `reindex [--transcripts]`                                                   | Rebuild the claim index, or the transcript index from the transcript store.        |
| `history <tier>`, `at <tier> <time>`, `status`                              | The commit log, time travel and counts.                                            |
| `index [--transcripts]`, `index-built [--transcripts]`                      | An index on stdout, for a read replica; when it was built.                         |
| `import-loro <docs-dir>`, `verify-import <docs-dir> <old-root> <queries>`   | Move a Loro vault into an empty one, then check records, history and recall.       |
| `migrate <manifest.jsonl> [--deny file] [--deny-passing N] [--report file]` | Copy documents and vault-cite sources in; report exclusions and unsaved citations. |
| `collect <spec.json> <out-dir> [--guarded]`                                 | Build a migration manifest; `--guarded` requires local known-value scanning.       |
| `transcripts collect <out.jsonl> <dir>... --deny file`                      | Read Claude Code transcripts into a scanned manifest, on the host that holds them. |
| `transcripts ingest <manifest.jsonl> [--tier personal\|agent]`              | Write a transcript manifest into a private tier; a rerun adds nothing.             |
| `serve [--host H] [--port P]`                                               | Serve the agent operations over MCP.                                               |

Run `pnpm --filter @petalnet/vault-engine vault <command>`, or `node src/cli.ts`. Environment:

- `VAULT_ROOT`: where the vault lives on this host (default `~/.local/share/vault`).
- `VAULT_AGENT`: writer identity for the local CLI and trusted single-writer loopback service. It does not authenticate a remote caller.
- `VAULT_AGENT_GRANTS`: optional path to an administrator-controlled JSON array of `{ "agent": "reader", "sha256": "<lowercase SHA-256 of bearer token>", "tiers": ["shared"] }` records. With no grant file configured, `serve` uses its configured writer and existing read access for all loopback clients. With a file configured it requires a valid credential on every request; an invalid file or credential does not enable trusted mode. Omitted tiers in a grant default to shared only. Provision a distinct, cryptographically random URL-safe token (at least 32 characters) per workload through its credential manager. Send it in `Authorization: Bearer …` over a protected transport and restart the service to load changed grants.
- `VAULT_CITE`: the vault-cite CLI as a command line, for example
  `node /checkout/packages/vault-cite/src/cli.ts`, or the same behind `ssh`.

## Hosts

One host holds the vault and runs every write. `scripts/vault.sh` is the CLI with that host's
settings, and `vault.sh serve` is the MCP server agents on that host connect to. Other hosts use
`scripts/client.sh`, which runs each command there over ssh and, after a command that writes,
copies the claim and transcript indexes back when they changed, so local readers never need the
network. These SSH and full-index replication paths assume trusted users. Record ownership guards against accidental edits through the engine; it is not a host security boundary. A process with direct write access to the store or control over the service can bypass it.

Each new record has a stable `owner`. Reads depend on tier grants, not ownership. A peer can use an unchanged topic and cite a readable source or its existing passages. Adding a passage changes the source: use a separate direct source for a new quotation if you do not own the original. Retiring a source immediately flags dependent claims in recall; each claim's owner can persist the flag by reconciling. Older records without `owner` use their recorded writer. If neither field exists, only the trusted loopback writer or local CLI can adopt the record by editing it.

Sources can carry a logical Markdown `note_path` independent of their stable evidence ID. Rebuild the recall index on upgrade so scoped readers have current provenance. `serve` still rejects browser origins and non-loopback hosts. `scripts/deploy.sh` installs a release
from `main` into its own directory and switches `current` to it; `scripts/cite-one.sh` runs one
vault-cite capture, capped and serialized.

## Migration

`vault migrate` reads a JSONL manifest. A `document` entry is copied in verbatim as a source with
one passage per heading section; a `capture` entry is a vault-cite source record. Any entry whose
path, title, frontmatter, text or URL contains a deny-list keyword is reported by path or ID and not
stored, as is any entry the secret scan refuses. Matching compares letters and digits only.
`--deny-passing N` migrates a document with at most N matching sections, without those sections.
URLs a document cites resolve to saved sources where one exists; the rest are reported as unsaved
citations. Originals are only read, and rerunning a manifest converges. A `capture` entry may carry
an `excerpt` of the saved text; it becomes the source's first passage, so recall finds a source
before any claim cites it.

`vault collect <spec.json> <out-dir>` builds that manifest from where lab content lives. The spec
(`CollectSpec` in `src/collect.ts`) names up to three kinds of input:

```json
{
	"gallery": { "db": "/path/tasks.db", "origin": "gallery" },
	"notes": [{ "dir": "/path/notes", "origin": "agent-memory", "kind": "memory", "tier": "agent" }],
	"cite": { "db": "/path/index-v2.sqlite", "tier": "shared" }
}
```

- `gallery` reads the `artifacts` table. A `shared` row goes to the `shared` tier and a `private`
  row to `personal`. An HTML or interactive page becomes markdown: its title, headings, text, list
  items and links stay; scripts, styles, inline data and embedded media go.
- `notes` takes the `.md` files directly inside each folder.
- `cite` reads vault-cite's `sources` table and takes the start of each source's extracted text as
  its excerpt (`excerptChars`, default 2 000).

One document contributes at most `maxChars` characters (default 100 000); a longer one is stored
without its tail and says so where it ends. `<out-dir>/collect.json` lists what was cut, which
pages had no readable text and are stored as their title, which sources had no extracted text, and
what was skipped, by origin only. Notes are copied into the collection, so editing the original
after collection cannot change the text named by the manifest.

Document identity is its kind and origin. Migration follows that document's replacement chain:
unchanged content is a no-op, and an edit creates a new source and marks the previous head replaced.
The replacement and stale flags for claims in the same tier commit together; reconciliation then
flags claims in other tiers. Old passages stay intact. Reverting to an older text creates another
version. A refused replacement leaves the previous source active. Changes to the capture timestamp
alone do not create a version. A retracted, broken, cyclic or foreign replacement chain is excluded.
An emptied existing document gets a version with no passages; a new empty document is excluded.

## Transcripts

Agent session transcripts are the vault's episodes: `recall` with `passages: true` finds what an
agent did and said, by its own words. `vault transcripts collect <out.jsonl> <dir>... --deny file`
reads every `.jsonl` file under the folders it is given (Claude Code's `~/.claude/projects`) and
writes one source per session and UTC day, split into parts of 250 passages. A passage is about
1 500 characters of consecutive lines, each prefixed with its time; its heading is the session and
the time it starts. User and assistant text, tool calls (the command, message or query) and the
text of tool results are kept; thinking, images, compaction summaries, inline data and long base64
or hex runs are not. User text is cut at 4 000 characters, a tool call at 1 200 and a tool result at
1 000.

Every filter reads a line whole, before it is cut. A line the outbound scanner (rules and the lab's
known secrets, below) flags is dropped whole: never redacted, because what a pattern misses of a
secret it half-matched would survive. A deny-list keyword in the file's path, the message's working
directory or the line drops the line. Either way the result of a dropped tool call goes too: a
denied Read's result need not name the denied subject, and a refused `vault get`'s result is the
secret. `--deny` is required, and collection exits 2 when the scanner is unavailable. A message
copied into a later file (forks and resumed sessions copy their parent's) is kept only in the
oldest file, so always collect the same roots: a source is named by its file, and a fork whose
parent is no longer read would emit that history again under new names. A day that has not ended in
UTC is left for a later run. The manifest is written mode 600. Collection runs where the
transcripts are, so only filtered text leaves that host.

`vault transcripts ingest` writes the manifest into the transcript store for the `personal` tier
(or `agent`; never `shared`): one note per source in `<root>/transcripts/<tier>/`, in the same
format as a source note, outside the repo. Transcripts are large and written once, so they are
never committed, and they have their own index, `<root>/transcripts.sqlite`, which an ingest adds
to and `vault reindex --transcripts` rebuilds; rebuilding the claim index after a write never
touches them. Each source is checked against its schema and secret-scanned before its note is
written: a passage the scan flags has each flagged entry (a timed line and its continuation lines)
replaced by `[REDACTED:<rules>]`, keeping its time, and a passage still flagged after that is
replaced whole; the report counts redactions by rule, never content. A source already in the vault
is skipped and passages are never rewritten, so a rerun adds nothing; a present source whose
passages differ is listed as `changed`. When the rules improve, `vault transcripts redact` rescans
the whole store, rewrites every note with a newly flagged passage the same way and rebuilds the
transcript index. A claim cannot cite a transcript; quote what it showed in a `direct` source
instead.

## Agent memory, read in place

janet-memory is not copied into the vault. A checkout of it sits in the notes tree at
`<root>/notes/memory/`, ignored by the vault's repo (which is never pushed anywhere), so Obsidian
shows memory beside the tiers. Whatever delivers the checkout keeps it on janet-memory master;
nothing in the engine writes to it. `vault reindex --memory` builds `<root>/memory.sqlite` from it:
one source per top-level note (`AGENTS.md` aside), each heading section a passage, in the agent
tier, titled with the note's path and the checkout's short commit; a section the secret scan flags
is left out. Notes are read from the checkout's commit, never its working tree, so the cited commit
always holds the cited text. It then rebuilds the claim index. Recall searches it beside the claim and transcript indexes.

An agent-tier claim may cite a memory note whole as `[[memory/<name>]]` (`source::`, `supports::`
or `contradicts::`), which Obsidian resolves in the checkout. The note must be in the checkout when
the claim is written; once it leaves master the claim stays and recall shows that source as
retracted.

## Outbound secret scanning

Run `node packages/vault-engine/src/scan-cli.ts` (installed bin: `vault-scan`) on the agent host
before sending memory, cards, bundles or other text to a storage host or an external model. Send
the complete candidate on stdin. stdout is always empty. The caller holds the candidate in memory
and releases it only after exit 0:

- `0`: the rule scan and known-value comparison passed.
- `1`: a match; stderr is one JSON line with safe rule IDs, such as `{"rules":["known-secret"]}`.
- `2`: scanner unavailable; stderr is `{"error":"scanner-unavailable"}`. Missing configuration,
  malformed provider output, timeouts and oversized input all refuse the candidate.

Any nonzero exit or signal must block the outgoing text. The command never returns matched text,
entry names, offsets or fingerprints. Input must be UTF-8 and at most 16 MiB. The comparison is
literal, so encoded or transformed values require their own detection rules.

`VAULT_SECRET_PROVIDER_ARGV` is a required JSON argv array, for example
`["/path/to/private-provider"]`. It runs directly without a shell, with closed stdin and discarded
stderr. Authentication belongs in the provider's environment, never argv. Provider stdout must be
a nonempty JSON object mapping entry names to strings, or to nonempty objects of string fields.
Output is consumed in memory, limited to 16 MiB and 15 seconds. No secret values or derived caches
are written to disk. Do not install the provider or secret comparison data on the storage host.

`VAULT_SECRET_POLICY` optionally names an absolute path to a private JSON policy. Keep this file
outside the repository. It accepts `skipEntries` (entry names), `skipFields` (objects with `entry`
and `field`), and the booleans `skipShortValues`, `skipPaths`, `skipUrls`. Lists default empty and
booleans default true. Direct string entries use field name `value`. Short values have fewer than
eight characters. Path skips cover POSIX and Windows paths. URL skips apply to HTTP(S) URLs with no
userinfo, query, fragment or rule match. URLs with credentials stay in the comparison set. Rule
checks always run, regardless of policy skips. Invalid policies fail closed.

`vault collect spec.json /fresh/output --guarded` loads this scanner once before collection.
Gallery rows are read one at a time. Notes, raw gallery content, converted text, manifest metadata
and capture excerpts are scanned before they are written. Refused documents are omitted; a refused
origin is withheld from the report. The output directory must not exist, so stale unscanned files
cannot join a later transfer. Transfer only this completed collection, and preserve or remap the
manifest's file paths to the scanned copies. Never copy raw inputs to the storage host to scan them
there. Plain `collect` applies the rule scan only and is unsuitable for outbound transfer. This
package does not schedule collection or configure remote transport.

## Recall log

`recall` and `research_check` append what they returned to `<root>/log/recall.jsonl`. With the op
log, which records the claims an agent went on to cite, this is the label source for a later
reranker.

## Moving off Loro

Until 2026-11, each tier was a Loro CRDT document (`<root>/docs/<tier>.loro`). `vault import-loro
<docs-dir>` reads those files, never changing them, into an empty vault: every Loro change becomes
one commit with its author, time and message, and transcript sources go to the transcript store.
`vault verify-import <docs-dir> <old-root> <queries>` then compares the vault with the Loro files
record by record, checks counts and that every change is accounted for, and runs each query line
against the old index and the new ones, which must match the same claims and passages. The engine
refuses a root that still holds `.loro` files and no notes. Both commands, and `loro-crdt`, go once
the old files are retired.
