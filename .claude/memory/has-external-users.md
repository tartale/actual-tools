---
name: has-external-users
description: Someone other than the owner uses this app as of 2026-12-28 -- flag anything potentially backwards-incompatible before merging it
metadata:
  node_type: memory
  type: project
---

As of 2026-12-28 this app has a user besides the owner, who asked that potentially
backwards-incompatible changes be flagged from then on.

They use the **detached site** the owner hosts (port 4277), not their own copy. So what matters most
is their saved draft in the browser and their numbers moving on their own; every `service deploy`
reaches them immediately. The draft exists only in their browser, under the site's address: changing
the localStorage key, its shape, or the site's URL would lose it, with no copy anywhere to restore.

**Why:** a change that is harmless on the owner's own setup can break, or silently change the numbers
of, a setup nobody here can see: another `config.json`, a detached-mode browser draft, the published
`ghcr.io` image or a git clone.

**How to apply:** before merging, check these and say which apply, in chat and in a
"Compatibility" section of the PR:
- saved data: `config.json`, `session.json`, `data-source.json`, and detached mode's localStorage
  draft (`runway.detachedMode.draft.v1`) must still load; new fields are optional, and absent means
  the old behavior
- an existing plan's numbers changing with no edit by its owner
- CLI commands or flags, environment variables, ports, file locations, API routes and response fields

If something is incompatible, wait for the owner's go-ahead instead of merging on green.
