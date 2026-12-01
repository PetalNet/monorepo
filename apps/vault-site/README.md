# vault-site

Renders the vault's notes repo (its tier directories plus the janet-memory checkout at `memory/`) as a private
[Quartz](https://quartz.jzhao.xyz) site (#1035). The site is served only behind SSO; the built pages are never committed.

```sh
nix build .#vault-site-build
VAULT_SITE_BASE_URL=host.example vault-site-build NOTES OUT
```

- `quartz.config.yaml` extends Quartz's defaults. Pages make no third-party requests (no Google Fonts, CDN math or
  analytics), git dates are off (frontmatter carries them), and alias redirects are off (source titles are too long for
  file names).
- `index.md` is the landing page; the build copies the notes' top-level directories next to it, so nothing is written
  into the notes.
- `src/topics.ts` writes each topic's claims into its page in that copy: grouped under their headings, each with its
  text, source type, status and a link to the claim, retracted and superseded ones in a collapsed callout.
- An active source with `owner` and `note_path` gets a `<tier>/owners/<owner>/<note_path>` page and a redirect from its record ID. Lookup uses the original case and directory; Quartz normalizes the URL. A leading dot in a path segment becomes `dot-` in the URL. Archive wikilinks resolve inside the owner and tier; ambiguous names and embeds stay literal. Test the packaged renderer with `bash apps/vault-site/test/archive.sh`.
- Tier prefixes are not access controls. Every reader of a build can download its content and search indexes. Build from shared-only input for a shared-only audience.
- `src/sanitize.ts` removes scripts, frames, embeds and event handlers from the rendered note bodies, because captured
  sources keep other sites' raw HTML.
- `workspace/build.ts` indexes full-text search terms and incoming and outgoing links at build time. A reader loads
  only a small local graph shard on opening a note. Search loads the title catalog and matching term shards; the
  vault graph loads its own edge list and Graphviz coordinates when opened. Neither graph runs a browser simulation.
  Quartz's original `static/contentIndex.json` remains available to explicit consumers.
- Quartz and its plugins are the pinned `quartz` package (`nix/janet-packages.nix`); builds fetch nothing.
