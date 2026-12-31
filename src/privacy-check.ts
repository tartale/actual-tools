#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { renderHelp } from "./cli-format.ts"
import type { HelpPage } from "./cli-format.ts"

// This repo is public, and the machine it's developed on holds a real budget. This stops real values
// from being committed, pushed or posted: the ones to look for are read from the gitignored files
// that already hold them, so there's no list of them to publish by accident. A match is reported by
// kind and place only, never by value, since the report may itself end up in a public log.

export interface PrivateTerm {
  kind: string
  pattern: RegExp
}

export interface AddedText {
  // Where it is, for the report: a file, or "commit message".
  place: string
  text: string
}

export interface PrivacyFinding {
  kind: string
  place: string
}

const HELP_PAGE: HelpPage = {
  usage: "./runway privacy COMMAND [OPTIONS]",
  description:
    "Checks for real credentials and personal data before they reach this public repo. Looks for the values in " +
    "this machine's own session.json, config.json and .env files, anything listed in .private-terms, and any " +
    "email or private network address. Claude Code runs it before every commit, push and pull request.",
  sections: [
    {
      label: "Commands",
      entries: [
        { name: "check", description: "Check everything not on origin yet: uncommitted changes, commits and their messages." },
        { name: "text", description: "Check text from standard input, such as a pull request description." },
      ],
    },
    {
      label: "Options",
      entries: [
        { name: "-h, --help", description: "Show this message and exit." },
      ],
    },
  ],
}

// Function to match a literal value wherever it isn't part of a longer word or number.
function literal(value: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i")
}

// Function to read a JSON file, or null when it's missing or unreadable.
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown
  } catch {
    return null
  }
}

// Function to get a URL's host when it names a particular machine, or null.
function privateHost(url: string): string | null {
  try {
    const { hostname } = new URL(url)
    return hostname === "localhost" || hostname === "127.0.0.1" ? null : hostname
  } catch {
    return null
  }
}

// Function to list the ways an amount of cents is likely to be written. Empty for a round figure:
// those identify nobody, and would match made-up examples.
export function amountForms(cents: number): string[] {
  if (!Number.isInteger(cents) || Math.abs(cents) < 1000_00 || cents % 100_00 === 0) return []
  const dollars = Math.abs(cents) / 100
  const grouped = dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return [String(Math.abs(cents)), dollars.toFixed(2), grouped, ...(dollars >= 10_000 ? [grouped.slice(0, -3)] : [])]
}

// Function to collect the values worth protecting from a saved session or plan. Names come back
// separately, since a common one ("Social Security") may already be all over the repo.
export function termsFromJson(value: unknown, file: string): { terms: PrivateTerm[]; names: PrivateTerm[] } {
  const terms: PrivateTerm[] = []
  const names: PrivateTerm[] = []
  const visit = (node: unknown, key: string): void => {
    if (Array.isArray(node)) node.forEach((each) => visit(each, key))
    else if (typeof node === "object" && node !== null) Object.entries(node).forEach(([childKey, child]) => visit(child, childKey))
    else if (typeof node === "number") {
      if (/amount|balance|basis|salary|expense|payment|principal|contribution|monthly/i.test(key)) {
        amountForms(node).forEach((form) => terms.push({ kind: `${key} from ${file}`, pattern: literal(form) }))
      }
    } else if (typeof node === "string" && node !== "") {
      if (key === "apiKey" || key === "budgetId" || key === "birthDate") terms.push({ kind: `${key} from ${file}`, pattern: literal(node) })
      else if (key === "baseUrl") {
        const host = privateHost(node)
        if (host != null) terms.push({ kind: `server address from ${file}`, pattern: literal(host) })
      } else if ((key === "name" || key === "label") && node.length >= 5) names.push({ kind: `${key} from ${file}`, pattern: literal(node) })
    }
  }
  visit(value, "")
  return { terms, names }
}

// Function to collect credentials and server addresses from a .env or .envrc file's assignments.
export function termsFromEnv(content: string, file: string): PrivateTerm[] {
  return content.split("\n").flatMap((line) => {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(["']?)([^"'#\s]+)\2/.exec(line)
    const [, name, , value] = match ?? []
    if (name == null || value == null || value.includes("$")) return []
    if (/_URL$/.test(name)) {
      const host = privateHost(value)
      return host != null ? [{ kind: `${name} from ${file}`, pattern: literal(host) }] : []
    }
    return /KEY|TOKEN|SECRET|PASSWORD|BUDGET_ID/.test(name) && value.length >= 8 ? [{ kind: `${name} from ${file}`, pattern: literal(value) }] : []
  })
}

// Function to read .private-terms: one extra value per line, with # for comments.
export function termsFromList(content: string): PrivateTerm[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => ({ kind: "a term from .private-terms", pattern: literal(line) }))
}

// Patterns that are personal whoever's they are, for a clone that has none of the files above.
const EMAIL = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g
const PUBLIC_EMAIL = /@(?:users\.noreply\.github\.com|github\.com|anthropic\.com|(?:[a-z0-9-]+\.)*example(?:\.[a-z]+)?|[^@]*\.(?:png|jpg|svg|js|ts|css))$/i
const PRIVATE_ADDRESS = /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/g
// The documentation's own example address.
const EXAMPLE_ADDRESS = "192.168.1.23"
// Where those patterns don't apply: other people's published code, credits included, and a commit's
// author, since a contributor may be happy to publish their own address.
const TERMS_ONLY = /^(?:package-lock\.json$|src\/vendor\/|author of )/

// Function to find everything private in some added text, one finding per kind and place.
export function findPrivate(added: readonly AddedText[], terms: readonly PrivateTerm[]): PrivacyFinding[] {
  const found = new Map<string, PrivacyFinding>()
  const report = (kind: string, place: string) => found.set(`${kind}\n${place}`, { kind, place })
  for (const { place, text } of added) {
    for (const term of terms) if (term.pattern.test(text)) report(term.kind, place)
    if (TERMS_ONLY.test(place)) continue
    if ((text.match(EMAIL) ?? []).some((email) => !PUBLIC_EMAIL.test(email))) report("an email address", place)
    if ((text.match(PRIVATE_ADDRESS) ?? []).some((address) => address !== EXAMPLE_ADDRESS)) report("a private network address", place)
  }
  return [...found.values()]
}

// Function to pull the added lines out of a git diff, grouped by file. A file's own path counts as
// added text too.
export function addedLines(diff: string): AddedText[] {
  const byFile = new Map<string, string[]>()
  let current: string[] | null = null
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false
      current = null
    } else if (!inHunk && line.startsWith("+++ b/")) {
      const file = line.slice("+++ b/".length)
      current = byFile.get(file) ?? [file]
      byFile.set(file, current)
    } else if (line.startsWith("@@")) inHunk = true
    else if (inHunk && line.startsWith("+")) current?.push(line.slice(1))
  }
  return [...byFile].map(([place, lines]) => ({ place, text: lines.join("\n") }))
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 })
}
const DIFF_OPTIONS = ["-p", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0"]

// Function to gather every private value this machine knows about.
function localTerms(root: string): PrivateTerm[] {
  const terms: PrivateTerm[] = []
  for (const file of ["session.json", "data/session.json", "config.json", "data/config.json"]) {
    const found = termsFromJson(readJson(join(root, file)), file)
    // A name the repo already uses isn't a secret; blocking it would only get in the way.
    const published = found.names.length > 0 ? git(["grep", "-hI", "", "HEAD"]) : ""
    terms.push(...found.terms, ...found.names.filter((name) => !name.pattern.test(published)))
  }
  for (const file of readdirSync(root).filter((name) => /^\.env/.test(name) && name !== ".env.template")) {
    terms.push(...termsFromEnv(readFileSync(join(root, file), "utf8"), file))
  }
  const list = join(root, ".private-terms")
  if (existsSync(list)) terms.push(...termsFromList(readFileSync(list, "utf8")))
  return terms
}

// Function to gather everything that isn't on origin yet: uncommitted changes, new files,
// and each commit, since a value removed by a later commit is still published by the earlier one.
function unpublished(): AddedText[] {
  const lines = (output: string) => output.split("\n").filter((line) => line !== "")
  const newFiles = lines(git(["ls-files", "--others", "--exclude-standard"]))
  const commits = lines(git(["rev-list", "HEAD", "--not", "--remotes=origin"]))
  return [
    ...addedLines(git(["diff", "HEAD", ...DIFF_OPTIONS])),
    ...newFiles.map((place) => ({ place, text: `${place}\n${readFileSync(place, "utf8")}` })),
    ...commits.flatMap((commit) => [
      ...addedLines(git(["show", "--format=", ...DIFF_OPTIONS, commit])),
      { place: `message of commit ${commit.slice(0, 7)}`, text: git(["show", "-s", "--format=%B", commit]) },
      { place: `author of commit ${commit.slice(0, 7)}`, text: git(["show", "-s", "--format=%an%n%ae%n%cn%n%ce", commit]) },
    ]),
  ]
}

// Function to get who the next commit would be attributed to, or "" when git has no identity set.
function nextAuthor(): string {
  try {
    // Without an identity git explains how to set one, which only the commit itself needs to say.
    return execFileSync("git", ["var", "GIT_AUTHOR_IDENT"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  } catch {
    return ""
  }
}

// Function to report a usage error and exit
function usage(message: string): never {
  process.stderr.write(`${message}\n\n${renderHelp(process.stderr, HELP_PAGE)}\n`)
  process.exit(1)
}

// Function to run the check. Exits 1 when it finds something, so a hook or CI step stops there.
function main(): void {
  const [command, ...rest] = process.argv.slice(2)
  if ([command, rest[0]].some((argument) => argument === "-h" || argument === "--help")) {
    const known = command === "check" || command === "text"
    process.stdout.write(`${renderHelp(process.stdout, known ? { ...HELP_PAGE, usage: `./runway privacy ${command} [OPTIONS]` } : HELP_PAGE)}\n`)
    return
  }
  if (command !== "check" && command !== "text") usage(command == null ? "Missing subcommand" : `Unknown privacy subcommand: ${command}`)
  if (rest[0] != null) usage(`Unknown option: ${rest[0]}`)

  const added = command === "text" ? [{ place: "text", text: readFileSync(0, "utf8") }] : [...unpublished(), { place: "author of the next commit", text: nextAuthor() }]
  const findings = findPrivate(added, localTerms(process.cwd()))
  if (findings.length === 0) return
  process.stderr.write("Stopped: this would publish private details to a public repo.\n")
  findings.forEach(({ kind, place }) => process.stderr.write(`  ${place}: ${kind}\n`))
  process.stderr.write("Use a made-up value instead. The values themselves are left out here on purpose.\n")
  process.exit(1)
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href) main()
