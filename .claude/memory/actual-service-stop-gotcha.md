---
name: actual-service-stop-gotcha
description: "FIXED 2026-09-22 -- ./actual service stop once took down production while restarting dev, then silently ignored --dev; kept for the rules that came out of it (dev servers are always fair game, production isn't)"
metadata:
  node_type: memory
  type: project
---

Two bugs in `./actual service stop`, both fixed 2026-09-22:

- `stop --dev` and `stop -p <dev port>` also stopped production, because the teardown ran before the
  flags were looked at and covered the whole compose project. It is now scoped to the one service
  `--mode` selects, and `--dev` skips docker entirely.
- After that fix, `--dev` was still dropped by the argument parser's catch-all, so `stop --dev`
  looked at the production port, found nothing to do and reported success while the old dev server
  kept answering. See [[fresh-restart-dev-servers-on-landing]].

**Standing rule from the user (2026-09-22):** a dev server (ports `4278`/`4279`) can be stopped or
restarted at any time, by any developer, without asking. Production (`4276`/`4277`) still gets the
normal care around shared state.

**How to apply:** after stopping something, check the port rather than trusting the command's report.
