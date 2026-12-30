---
name: repo-is-public
description: This repo is public and meant for anyone to run -- keep personal data and details of any one person's setup out of docs, memories, tests, commits and PRs
metadata:
  node_type: memory
  type: feedback
---

The user asked (2026-12-29) that the docs and project memories treat this as a project anyone could
run, with nothing about their own hosting or network.

**Why:** the GitHub repo is public, and memories in `.claude/memory/` are committed to it.

A hook blocks commits, pushes and `gh` posts containing known private values
(`./actual privacy`, see docs/reference.md). It can't catch a value it doesn't know, or one in an image
or a `--body-file`, so the rule below still matters. If it blocks something, change the text; never
route around it.

**How to apply:** use made-up names, dates and figures in examples and tests. Report a check against a
real plan as "matched exactly", without the numbers. Details of the user's own network, hosting or
finances go in user-scope memory, never here. The same goes for commit messages, PRs and issues.
