---
name: sandbox-native-service
description: actual-tools' own production deployment now runs inside this sandbox container itself (native node process, no server/docker-socket) -- ports, data path, pidfile scheme, SessionStart hook; supersedes sre-deployment-responsibility
metadata:
  node_type: memory
  type: project
---

As of 2026-10-21, this sandbox's docker CLI and socket were removed (security) and the
server-hosted production containers were stopped, per [[sandbox-runs-the-service]] (the general
shape, first established the same day on a different project). actual-tools' production now runs
*inside this sandbox container*, natively, not via docker on the server.

**`./actual service start/status/stop/restart/logs`** now branch on a `dockerAvailable()` check
(not cached -- rechecked every call, since availability can change across sandbox rebuilds):
- Docker present: original `docker compose up -d` path, unchanged -- this stays correct for any
  external user self-hosting via the published `ghcr.io` image or `compose.yaml` directly.
- Docker absent (this sandbox, now): native fallback -- a plain background `node` process, pidfile
  + logfile under `<repo>/.tmp/run/<mode>/` (already gitignored). Killed by pidfile
  (`kill`/`kill -9` after a 10s wait), never `pkill -f` ([[pgrep-self-match]]). `status` uses a real
  HTTP check (`httpOk()` against `/api/dev/build-id`), not just a TCP connect, and reports
  `up`/`wedged`/`down`.
- The native path **never reads `AB_DATA_DIR`** (a server-host-absolute path meaningful only to a
  remote docker daemon's bind-mount resolution) -- it always uses this repo's own `./data`, where
  the real, live `config.json`/`session.json` already sit. No `.envrc` sourcing needed for the
  native path at all; that gotcha only applies to the (now unused) docker-on-server path described in
  the superseded [[sre-deployment-responsibility]].

**Two instances, same as before**: linked on port `4276`, detached on `4277` (dev ports `4278`/
`4279` unchanged). Both currently run natively and are expected to stay up continuously.

**Boot**: a `SessionStart` hook in `.claude/settings.json` runs `./actual service start` (linked)
then `./actual service start --mode detached` idempotently every session start, since this
sandbox's Claude process is effectively the container's own init/boot sequence and nothing else
supervises these processes across a container restart.

**Releases**: production runs from `.tmp/run/release`, an export of `origin/main`, never from the
working tree. The UI files are read from disk on every request, so before this existed, saving an
edit or switching branches in `/workspace` changed production immediately.

**How to apply**: after any sandbox restart, run `./actual service status [--mode detached]` for
both and report; after merging a change to `main`, run `./actual service deploy` (updates and
restarts both modes). `service restart` and the SessionStart hook reuse the existing release, so
neither picks up a merge.

**Hairpin-NAT workaround SUPERSEDED 2026-12-21**: when this sandbox ran on docker's default
bridge network (`172.17.0.0/16`), its docker host was the server itself, and a bridged container
can't loop back out to the host's own LAN-facing IP to reach a sibling service on that same host
-- so `actual.example`/`192.0.2.10:5007` timed out on every port, fixed at the time with
`--add-host actual.example:172.17.0.1` (the bridge gateway). That whole workaround is now
irrelevant -- see below for the current network shape, which doesn't have this problem at all.
Kept only for historical reasoning in case a default-bridge sandbox is ever used again.

**Current network: macvlan/ipvlan via router DHCP (as of 2026-12-21)**: the sandbox now runs on a
custom docker network ("Claude") with its own routable LAN IP. Docker assigns that IP itself, not
router, so it is pinned with `--ip 192.0.2.10` in `CS_DOCKER_FLAGS` (`.envrc-cs`, on the host). Before
it was pinned, a restart on 2026-12-28 moved it from `.18` to `.19` and the proxy returned 502
until it was repointed. If the proxy 502s while `service status` is up, compare `hostname -I` with
the proxy's destination first. It is not docker's default bridge. This has no hairpin-NAT limitation -- `actual.example` resolves via
plain DNS straight to `192.0.2.10` and connects fine, no `/etc/hosts` override needed or present.

This did introduce two new things to get right, both hit and fixed the same day:
- **The server's reverse proxy (`runway.actual.example` → the host) must point its upstream at this
  container's real IP (`192.0.2.10:4276`/`:4277`), not `localhost:4276`.** `localhost` only ever
  worked because the old bridge-mode container was reachable via the server's own loopback through
  docker's port-publishing NAT; macvlan has no such host-side port mapping at all, so `localhost`
  on the server now hits nothing. Symptom was `502` (immediate refusal, nothing listening).
- **router firewall needs an explicit rule for the server to initiate connections *into* this network**
  (`192.0.2.10`/`192.0.2.10` → `192.0.2.0/24`, matching the "Claude" network object as destination) --
  the mirror image of the already-existing rule for this container's own outbound calls to the server
  (`192.0.2.0/24` → `192.0.2.10:5007`, "Claude Sandbox Actual Tools Allow Actual Budget..."). Without
  it, the reverse-proxy's connection to the new upstream just hangs (`504`, not `502` -- dropped
  packet vs. immediate refusal is the tell). This rule alone wasn't enough, though --
- **The "Claude" network's own "Isolate Network" toggle silently overrides any firewall allow
  rule.** This is a separate, lower-layer setting (Network config, not Firewall Rules) that blocks
  inter-VLAN traffic regardless of what the classic advanced rules say. Had to be switched off for
  the server→container direction (added above) to actually take effect. If 502s/504s ever come back
  after a sandbox or router config change, check this toggle before re-deriving any of the above.

**How to check after any sandbox restart**: `cat /etc/hosts` should show no `actual.example`
override (plain DNS resolution is correct now); confirm end-to-end with
`curl -s --max-time 20 http://localhost:4276/api/retirement/check` (should return real account
data -- give it the full 20s, the first request after a restart is noticeably slower than
subsequent ones); and separately, from a browser on the LAN, confirm
`https://runway.actual.example` itself (not just `localhost` from inside the sandbox) --
that path depends on the reverse-proxy target and the router firewall/isolation settings above,
none of which a from-the-sandbox check can see.
