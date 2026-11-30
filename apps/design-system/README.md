# PetalNet design system

The shared **paper-and-ink** design-system reference, served at
**design.petalcat.dev** (a static Caddy file-server over `site/`, no build
step). It is the canonical implementation of
`homelab-docs/DESIGN.md`: tokens, type, spacing, components, motion, and a
themed, pixel-parity ProseMark editor/read demo.

## Layout

- `site/index.html` — the whole page (inline CSS + JS, self-hosted Geist fonts).
- `site/vendor/prosemark.bundle.js` — the ProseMark editor bundle.
- `site/fonts/` — self-hosted Geist / Geist Mono woff2 (no CDN; mirrors the `fontless` plugin).
- `docker-compose.yml` — the Caddy file-server that serves `site/` on 127.0.0.1 (fronted by Traefik).
- `eli-review-*.md`, `eli-pass4-queue.md` — design-review history.
- `test.mjs` — Playwright QA harness against the live site; run it with
  `pnpm --filter @petalnet/design-system exec node test.mjs`.

## Accessibility

Sizing uses relative units (rem/em/ch) so text and spacing honor the user's
browser font-size. Intentional px exceptions: 1px/2px hairline borders &
outlines, `@media` breakpoints, pill radii, and the ProseMark editor↔read
parity geometry (CodeMirror renders at fixed px; matching it keeps the two
views pixel-identical).
