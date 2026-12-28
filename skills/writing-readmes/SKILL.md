---
name: writing-readmes
description: Write or rewrite a project README for the people who'd use or build it. Use when asked to write, rewrite, shorten or review a README, or when a README has drifted from what the project actually does.
---

A README is for someone deciding whether to use the thing, not for someone already building it. If a section is
about contributing — repository layout, build steps, architecture, toolchain versions — move it to
CONTRIBUTING.md and link to it. Keep the README itself short enough to read end to end in under a minute.

Lead with one or two plain sentences: what it is and what it does. No "we", no marketing voice, no adjectives
that aren't facts. State what it actually does, not what it's meant to eventually do.

Say where it stands, honestly, near the top: how stable it is, and what's explicitly _not_ built yet as a flat
list. A reader trusts a project more for admitting what's missing than for staying quiet about it.

List features flat, one line each. Not grouped under bold headers with their own mini-essays — a feature is a
fact, not a pitch. Cut anything you can't state as a plain fact about what it does today.

Before finishing:

- Follow every link in the diff and confirm it resolves; a stale link left over from a rename or a move is an
  easy, common mistake.
- Don't claim something exists (a screenshot, a feature, a benchmark) that isn't actually in the repo yet.
- If you're not sure a claim is still accurate — something that depends on a process you didn't verify, a status
  you're inferring rather than confirming — don't write the uncertainty into the README itself; readers are
  deciding whether to use the thing, not debugging it with you. Either verify it, cut the claim, or flag it to
  whoever's reviewing the change so a human resolves it before it ships.
- Keep the change scoped to the docs. Don't re-run builds or touch code just because you're in the repo.
