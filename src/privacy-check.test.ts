import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { addedLines, amountForms, findPrivate, termsFromEnv, termsFromJson, termsFromList } from "./privacy-check.ts"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
// Put together here rather than written out, so this file passes the check it tests.
const EMAIL = ["someone", "mail.test"].join("@")
const ADDRESS = [10, 1, 2, 3].join(".")
const KEY = "0f1e2d3c-0000-4000-8000-123456789abc"

const kinds = (text: string, terms = termsFromList("")) => findPrivate([{ place: "a.md", text }], terms).map((finding) => finding.kind)

describe("what counts as private", () => {
  it("takes credentials, the server's host, birth dates and exact amounts from saved files", () => {
    const { terms, names } = termsFromJson(
      { baseUrl: "http://budget-box.test:5007/v1", apiKey: KEY, dashboard: { birthDate: "1961-02-03", planToAge: 95 }, accounts: [{ mortgageBalanceAsOf: 12345678, annualSalary: 90000_00 }], streams: [{ label: "Jamie's pension" }, { label: "Sam" }] },
      "config.json",
    )
    for (const text of [`KEY="${KEY}"`, "http://budget-box.test/", '"birthDate": "1961-02-03"', "owed $123,456.78", "about $123,456 left", "balance: 12345678"]) {
      expect(kinds(text, terms), text).toHaveLength(1)
    }
    // A round figure, an ordinary setting, and the same digits inside a longer number.
    expect(kinds("salary 90,000.00, plan to 95, id 9123456781", terms)).toEqual([])
    expect(names).toHaveLength(1)
    expect(kinds("jamie's pension starts", names)).toEqual(["label from config.json"])
  })

  it("doesn't treat a local server or a round amount as identifying", () => {
    expect(termsFromJson({ baseUrl: "http://localhost:5006" }, "session.json").terms).toEqual([])
    expect(amountForms(500_000_00)).toEqual([])
    expect(amountForms(12_34)).toEqual([])
  })

  it("reads credentials from env files, not ordinary settings or references", () => {
    const terms = termsFromEnv(`export AB_API_KEY="${KEY}"\nAB_BASE_URL=http://budget-box.test/v1\nAB_PORT=42760000\nMY_TOKEN=\${OTHER_TOKEN}\n# OLD_KEY=abcdefghij\n`, ".env")
    expect(terms.map((term) => term.kind)).toEqual(["AB_API_KEY from .env", "AB_BASE_URL from .env"])
    expect(kinds("see budget-box.test", terms)).toEqual(["AB_BASE_URL from .env"])
  })

  it("flags any email or private address, except ones meant to be public", () => {
    expect(kinds(`write to ${EMAIL}`)).toEqual(["an email address"])
    expect(kinds(`http://${ADDRESS}:80/`)).toEqual(["a private network address"])
    expect(kinds("noreply@anthropic.com me@users.noreply.github.com git@github.com a@example.com icon@2x.png 192.168.1.23 v10.0.0 1.10.1.2.3")).toEqual([])
    expect(findPrivate([{ place: "package-lock.json", text: EMAIL }, { place: "author of commit abc", text: EMAIL }], [])).toEqual([])
  })

  it("reads only the added side of a diff, with each file's own name", () => {
    const diff = "diff --git a/x.md b/x.md\n--- a/x.md\n+++ b/x.md\n@@ -1 +1,2 @@\n-old\n+new\n+++ b/fake\ndiff --git a/gone b/gone\n--- a/gone\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n"
    expect(addedLines(diff)).toEqual([{ place: "x.md", text: "x.md\nnew\n++ b/fake" }])
  })
})

describe("in a repo", () => {
  let dir: string
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" })
  const put = (file: string, content: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  const gate = (command: string) => spawnSync(join(dir, ".claude/hooks/privacy-gate.sh"), { input: JSON.stringify({ tool_input: { command } }), encoding: "utf8" })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "privacy-check-"))
    for (const path of ["runway", "lib", ".claude/hooks", "src/privacy-check.ts", "src/cli-format.ts", ".gitignore", "package.json"]) cpSync(join(REPO_ROOT, path), join(dir, path), { recursive: true })
    git("init", "-q", "-b", "main")
    put("notes.md", "Social Security\n")
    git("add", "-A")
    git("commit", "-qm", "start")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    put("data/session.json", JSON.stringify({ apiKey: KEY }))
    put("data/config.json", JSON.stringify({ streams: [{ label: "Social Security" }, { label: "Jamie's pension" }] }))
    put(".private-terms", "# mine\nElm Street\n")
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("lets clean work through, and names the repo already uses", () => {
    put("notes.md", "Social Security\nSocial Security again\n")
    expect(gate("git add -A && git commit -m tidy && git push")).toMatchObject({ status: 0, stderr: "" })
  }, 30000)

  it("blocks a commit or push with a private value anywhere in it, without repeating the value", () => {
    // In a new file, not staged yet: one command often adds, commits and pushes.
    put("script.sh", `API_KEY="${KEY}"\n`)
    const blocked = gate("git add -A && git commit -m add && git push")
    expect(blocked.status).toBe(2)
    expect(blocked.stderr).toContain("script.sh: apiKey from data/session.json")
    expect(blocked.stderr).not.toContain(KEY)
    // Committed, then removed: the first commit would still publish it.
    git("add", "-A")
    git("commit", "-qm", "add")
    git("rm", "-q", "script.sh")
    git("commit", "-qm", "remove")
    expect(gate("git push").stderr).toContain("script.sh: apiKey")
    // Nothing is being published, so it stays out of the way.
    expect(gate("git status").status).toBe(0)
  }, 30000)

  it("blocks private values in messages, pull requests and comments", () => {
    for (const command of ['git commit -m "Elm Street fix"', 'gh pr create --title x --body "elm street"', 'gh issue comment 1 --body "Jamie\'s pension"', "git -C . push # Elm Street"]) {
      expect(gate(command).status, command).toBe(2)
    }
    git("commit", "-q", "--allow-empty", "-m", "Elm Street")
    expect(gate("git push").stderr).toMatch(/message of commit \w+: a term from \.private-terms/)
  }, 60000)

  it("blocks when the check itself can't run", () => {
    rmSync(join(dir, "src/privacy-check.ts"))
    expect(gate("git push").status).toBe(2)
  }, 30000)
})
