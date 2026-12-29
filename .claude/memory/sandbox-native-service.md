---
name: sandbox-native-service
description: How ./actual service runs without docker (native node process) -- ports, data path, pidfile scheme, releases, SessionStart hook, and what to do after a merge or restart
metadata:
  node_type: memory
  type: project
---

`./actual service start/status/stop/restart/logs` pick one of two paths with a `dockerAvailable()`
check, made on every call:

- **Docker present**: `docker compose up -d`, for anyone self-hosting from `compose.yaml` or the
  published image.
- **Docker absent** (as in the Claude sandbox): a background `node` process, with its pidfile and log
  under `.tmp/run/<mode>/`. Killed by pidfile (`kill`, then `kill -9` after 10s), never `pkill -f`.
  `status` makes a real HTTP request to `/api/dev/build-id` and reports `up`/`wedged`/`down`. This
  path never reads `AB_DATA_DIR`; it always uses the repo's own `./data`.

**Ports**: linked `4276`, detached `4277`; with `--dev`, `4278` and `4279`.

**Data**: production reads and writes `data/config.json`, while `--dev` uses the repo root's
`config.json`. They are separate copies and are expected to drift. Both are gitignored.

**Boot**: a `SessionStart` hook in `.claude/settings.json` starts both modes, and does nothing if they
are already up. Nothing else supervises them, so a crash mid-session stays down until the next start.

**Releases**: production runs from `.tmp/run/release`, an export of `origin/main`, never from the
working tree. The UI files are read from disk on every request, so running from the working tree would
put every saved edit or branch switch straight into production.

**How to apply**:
- After merging to `main`, run `./actual service deploy`, which updates and restarts both modes.
  `service restart` and the SessionStart hook reuse the existing release, so neither picks up a merge.
- After a restart, run `./actual service status` for both modes, then
  `curl -s --max-time 20 http://localhost:4276/api/retirement/check`. The first request is slow.
