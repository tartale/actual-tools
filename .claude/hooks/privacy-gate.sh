#!/usr/bin/env bash
# Claude Code PreToolUse hook (see .claude/settings.json). Before a command that commits, pushes or
# posts to GitHub, checks the command itself (commit messages and pull request text are in it) and
# everything not on origin yet. This repo is public, so once something is pushed it's too late.
set -euo pipefail

input="$(cat)"
if ! grep -qE 'git +(-[^ ]+ +([^-][^ ]* +)?)*(commit|push)|gh +((pr|issue|release) +(create|edit|comment|review|merge)|api)' <<< "${input}"; then
  exit 0
fi

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
# Exit code 2 is what blocks the command and shows Claude why, so anything going wrong here blocks too.
./runway privacy text <<< "${input}" || exit 2
./runway privacy check || exit 2
