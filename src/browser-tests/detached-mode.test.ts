import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { devices } from "playwright"
import type { Browser, BrowserContextOptions, Page } from "playwright"

import { startAppServer } from "../app-server.ts"
import type { RunningServer } from "../app-server.ts"
import { launchBrowser } from "./launch-browser.ts"

// Browser-driven tests for detached mode (issue #38) -- a whole server run with AB_MODE=detached,
// not a runtime login choice (see app-server.ts's own MODE gate, which is what makes this
// server-driven design real rather than cosmetic). Unified onto the real Retirement page's own
// Plan/Expense Projection/Accounts/Simulation Settings cards and STATE/render pipeline
// (2026-09-22) -- there's no bespoke #page-detached or minimal account editor left at all, so
// these tests drive the exact same elements the linked/file-mode browser tests do
// (src/browser-tests/app-ui.test.ts). Its own accounts/transactions import was unified onto file
// mode's exact same header-chip + modal UI the same day, per the user's own "these should match"
// request -- there is no detached-only import control left to test separately from that shared one.
// POST /api/retirement/detached/{check,state,parse-accounts,expense-categories} and the MODE gate
// itself are covered at the route level (app-server.test.ts); what neither reaches is the client's
// own half: that a detached server skips the login modal entirely at boot and lands straight on
// #page-retirement with its own nav/subline hidden, that the shared import modal actually merges
// into the client-held draft instead of POSTing to file mode's own persistent /api/data-source,
// that the real rich account editor persists a detached-mode edit (there's no server-side override
// store to fall back on if the client-side merge is wrong), and (the whole point of "data lives
// only in the browser") that the plan/account/transactions state actually survives a reload via
// localStorage with no server ever told about it.
//
// No mocked Actual fetch needed at all -- detached mode never talks to Actual (that's the point),
// and its own routes are reachable with no login step of any kind.

const UI_DIR = fileURLToPath(new URL("../app-ui", import.meta.url))

const browser = await launchBrowser()

afterAll(async () => {
  await browser?.close()
})

let dir: string
let server: RunningServer | null = null
let page: Page | null = null

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "detached-mode-test-"))
})

afterEach(async () => {
  await page?.close()
  page = null
  if (server) await server.close()
  server = null
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

async function openDetachedPage(contextOptions: BrowserContextOptions = { viewport: { width: 1400, height: 1000 } }): Promise<{ page: Page; errors: string[] }> {
  server = await startAppServer({
    sessionPath: join(dir, "session.json"),
    dataSourceSessionPath: join(dir, "data-source.json"),
    configPath: join(dir, "config.json"),
    irsLimitsPath: join(dir, "irs-limits.json"),
    federalTaxBracketsPath: join(dir, "federal-tax-brackets.json"),
    irsLifeExpectancyPath: join(dir, "irs-life-expectancy.json"),
    federalPovertyGuidelinesPath: join(dir, "federal-poverty-guidelines.json"),
    uiDir: UI_DIR,
    mode: "detached",
  })
  const opened = await (browser as Browser).newPage(contextOptions)
  page = opened
  const errors: string[] = []
  opened.on("pageerror", (error) => errors.push(error.message))
  await opened.goto(server.url)
  await opened.waitForSelector("#page-retirement.active", { timeout: 10000 })
  return { page: opened, errors }
}

// runExclusive (app.js) deliberately DROPS a change rather than queuing it if a previous one's own
// round trip (patchPlan/patchAccount, awaiting detachedState()) is still in flight -- a documented
// tradeoff (see its own doc comment) to keep a double-click from interleaving two chains, not a bug.
// A real person tabbing through fields leaves a visible gap between each; this waits for the same
// gap deterministically (the page adds body.busy for the duration of each exclusive round) instead
// of relying on Playwright's own fill+Tab happening to be slow enough, which is what let a field's
// edit occasionally get silently dropped under full-suite parallel load (detachedState() is a real
// fetch, not instant) -- surfacing much later as a reload reading back a stale/default value with
// no error anywhere, not as a visible failure at the point the edit was actually lost.
async function waitIdle(ui: Page): Promise<void> {
  await ui.waitForFunction(() => !document.body.classList.contains("busy"))
}

// Fills the Plan card's own fields and commits each -- .press("Tab") forces the blur every one of
// these fields' own "change" (or, for the money field, "moneycommit" on blur -- see
// attachMoneyFormatting) listener needs, the same as a real person tabbing to the next field.
async function fillPlanFields(ui: Page): Promise<void> {
  await ui.locator("#birthDate").fill("1975-01-01")
  await ui.locator("#birthDate").press("Tab")
  await waitIdle(ui)
  await ui.locator("#retireAges").fill("55")
  await ui.locator("#retireAges").press("Tab")
  await waitIdle(ui)
  await ui.locator("#planToAge").fill("90")
  await ui.locator("#planToAge").press("Tab")
  await waitIdle(ui)
  await ui.locator("#fileModeAnnualExpense").fill("40000")
  await ui.locator("#fileModeAnnualExpense").press("Tab")
  await waitIdle(ui)
}

// Opens the same shared import modal file mode's own header chips use (see #dataSourceChip's own
// doc comment in index.html) and submits an accounts file, an optional transactions file, or both
// -- exactly the flow a detached-mode person actually clicks through, rather than driving the
// underlying routes directly.
async function importViaModal(ui: Page, { accountsCsv, transactionsCsv }: { accountsCsv?: string; transactionsCsv?: string }): Promise<void> {
  await ui.locator("#dataSourceChip").click()
  await ui.waitForSelector("#loginBackdrop.open")
  if (accountsCsv !== undefined) {
    await ui.locator("#importFilePicker").setInputFiles({ name: "accounts.csv", mimeType: "text/csv", buffer: Buffer.from(accountsCsv) })
  }
  if (transactionsCsv !== undefined) {
    await ui.locator("#importTransactionsFilePicker").setInputFiles({ name: "transactions.csv", mimeType: "text/csv", buffer: Buffer.from(transactionsCsv) })
  }
  await ui.locator("#loginSubmitBtn").click()
}

describe.skipIf(!browser)("Detached mode in a browser", () => {
  it("lands directly on #page-retirement with no login modal, nav and the Actual-Budget subline hidden, Budget internally disabled", async () => {
    const { page: ui, errors } = await openDetachedPage()
    expect(await ui.locator("#loginBackdrop").isVisible()).toBe(false)
    // Removed entirely for detached mode (2026-09-22, per the user's own request) -- there's only
    // ever one page here (Budget never works), and no Actual connection to be a "companion" to.
    expect(await ui.locator(".sections").isHidden()).toBe(true)
    expect(await ui.locator(".wordmark .subline").isHidden()).toBe(true)
    expect(await ui.locator('.section-item[data-section="budget"]').evaluate((el) => el.classList.contains("disabled"))).toBe(true)
    expect(await ui.locator("#logoutBtn").getAttribute("title")).toBe("Clear my data")
    expect(errors).toEqual([])
  }, 60000)

  it("adds an account through the real Accounts card, edits its type, and renders a real Bridge/Monte Carlo result", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await fillPlanFields(ui)

    // Named to not collide (Playwright's hasText is case-insensitive) with the seeded example
    // account -- "Example brokerage" -- which is present here too, see defaultDetachedDraft.
    await ui.locator("#newAccountName").fill("New Account")
    await ui.locator("#newAccountBalance").fill("500000")
    await ui.locator("#addAccountBtn").click()
    await ui.waitForFunction(() => document.querySelector("#accountsList")?.textContent?.includes("New Account") ?? false)

    // A fresh account defaults to type "other" (same as a fresh file/linked-mode account -- see
    // applyAccountPatch's own not-found branch), so the portfolio-only fields (allocation, expected
    // return) start hidden -- picking a real portfolio type here is what a person configuring a
    // brand new detached-mode account would actually do next, and is what proves patchAccount's
    // detached-mode branch actually persists an edit (not just that adding an account works).
    const row = ui.locator("#accountsList .account-row", { hasText: "New Account" })
    await row.locator("select[data-field='type']").selectOption("brokerage")
    // Scoped to THIS row, not the whole #accountsList -- the seeded example account is already a
    // portfolio type and already shows its own Allocation field, so a list-wide text check would
    // pass immediately regardless of whether this edit took effect at all.
    await row.locator("select[data-field='allocationPreset']").waitFor({ state: "visible" })

    // A findings-group already exists from the boot-time check (the seeded example account alone);
    // poll for the SPECIFIC number the new account's type edit above should produce as the wait
    // condition itself, not just "a findings-group exists" (true of the pre-edit result too) or
    // "Monte Carlo" (also true of an intermediate render that can land between the edit and
    // scheduleRecheck's own 500ms-debounced settle).
    await expect.poll(async () => (await ui.locator("#checkResult").textContent()) ?? "", { timeout: 20000 }).toContain("reachable at retirement (100%)")
    const resultText = await ui.locator("#checkResult").textContent()
    expect(resultText).toContain("Bridge")
    expect(resultText).toContain("Monte Carlo")
    expect(errors).toEqual([])
  }, 60000)

  it("Salary COLA is disabled until Rule of 55 is active, and its percent round-trips through a reload", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await fillPlanFields(ui)

    await ui.locator("#newAccountName").fill("New 401k")
    await ui.locator("#newAccountBalance").fill("200000")
    await ui.locator("#addAccountBtn").click()
    await ui.waitForFunction(() => document.querySelector("#accountsList")?.textContent?.includes("New 401k") ?? false)

    const row = ui.locator("#accountsList .account-row", { hasText: "New 401k" })
    await row.locator("select[data-field='type']").selectOption("traditional-401k")
    const colaInput = row.locator("input[data-field='salaryColaRate']")
    await colaInput.waitFor({ state: "visible" })
    // ruleOf55Active starts false for a fresh account (no separation age set yet) -- Salary COLA
    // only means anything once there's a salary being grown, so it stays disabled until then, same
    // as Annual salary/Employer match/...up to this % of pay right alongside it.
    expect(await colaInput.isDisabled()).toBe(true)

    await row.locator("[data-field='ruleOf55Active']").check()
    await expect.poll(() => colaInput.isDisabled(), { timeout: 15000 }).toBe(false)

    await colaInput.fill("3")
    await colaInput.press("Tab")
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 }) // settle the debounced recheck before reloading

    await ui.reload()
    await ui.waitForSelector("#page-retirement.active", { timeout: 10000 })
    await ui.waitForFunction(() => document.querySelector("#accountsList")?.textContent?.includes("New 401k") ?? false)
    const reloadedRow = ui.locator("#accountsList .account-row", { hasText: "New 401k" })
    // Round-tripped through patchAccount's percent/decimal conversion (3 -> 0.03 stored -> 3 shown
    // again), not just whatever raw string was typed.
    expect(await reloadedRow.locator("input[data-field='salaryColaRate']").inputValue()).toBe("3")
    expect(errors).toEqual([])
  }, 60000)

  it("a spouse's Social Security follows their own birth date, survives a reload, and blurs in privacy mode", async () => {
    const { page: ui, errors } = await openDetachedPage() // the example was born 1986-01-01
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    await ui.evaluate(() => document.querySelector<HTMLElement>('[data-section="retirement-income"] .card-fold-toggle[aria-expanded="false"]')?.click())
    await ui.locator("#addSocialSecurityBtn").click()
    const row = ui.locator(".ss-stream-row")
    await row.waitFor()
    expect(await row.locator(".ss-birth-date").inputValue()).toBe("1986-01-01")

    const spouseCheck = ui.waitForResponse(async (r) => r.url().endsWith("/detached/check") && ((await r.json()) as { incomeStreams?: unknown[] }).incomeStreams?.length === 1)
    await row.locator(".ss-label").fill("Spouse")
    await row.locator(".ss-67").fill("2000")
    await row.locator(".ss-claim-age").selectOption("67")
    await row.locator(".ss-birth-date").fill("1990-01-01")
    await ui.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    const { incomeStreams } = (await (await spouseCheck).json()) as { incomeStreams: { startAge: number }[] }
    expect(incomeStreams[0]?.startAge).toBe(71)

    await ui.reload()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    expect(await row.locator(".ss-birth-date").inputValue()).toBe("1990-01-01")

    await ui.locator("#privacyToggle").click()
    for (const field of [".ss-birth-date", ".ss-claim-age"]) {
      expect(await row.locator(field).evaluate((el) => getComputedStyle(el).filter)).toContain("blur")
    }
    expect(errors).toEqual([])
  }, 60000)

  it("unchecking a debt's 'already included' adds its payment to expenses, and survives a reload", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    await ui.evaluate((today) => {
      const key = "runway.detachedMode.draft.v1"
      const loan = { type: "debt", mortgageInterestRate: 0.05, mortgageMonthlyPayment: 1000_00, mortgageBalanceAsOfDate: today, mortgageBalanceAsOf: 100000_00 }
      const brokerage = { id: "b", name: "Brokerage", balance: 500000_00, type: "brokerage" }
      const dashboard = { birthDate: "1986-01-01", retirementAges: [65], fileModeAnnualExpense: 50000_00 }
      localStorage.setItem(key, JSON.stringify({ dashboard, accounts: [brokerage, { id: "m", name: "Mortgage", balance: -100000_00, ...loan }, { id: "r", name: "Rental Mortgage", balance: -100000_00, ...loan }] }))
    }, new Date().toISOString().slice(0, 10))
    await ui.reload()
    const row = ui.locator('.account-row[data-account-id="m"]')
    const included = row.locator("input[data-field='mortgagePaymentInExpenses']")
    expect(await included.isChecked()).toBe(true)
    expect(await row.textContent()).toContain("Your expenses drop by $1,000")

    const header = () => ui.locator("#summaryTiles").textContent()
    await expect.poll(header, { timeout: 15000 }).toContain("$50,000.00/yr")

    await included.uncheck()
    await expect.poll(() => row.textContent(), { timeout: 15000 }).toContain("Adds $1,000")
    await expect.poll(header, { timeout: 15000 }).toContain("$62,000.00/yr")
    expect(await ui.locator("#summaryTiles .tile-note li").allTextContents()).toEqual(["Mortgage: $12K"])
    await waitIdle(ui)
    await ui.locator('.account-row[data-account-id="r"] input[data-field="mortgagePaymentInExpenses"]').uncheck()
    await expect.poll(header, { timeout: 15000 }).toContain("$74,000.00/yr")
    expect(await ui.locator("#summaryTiles .tile-note li").allTextContents()).toEqual(["Mortgage: $12K", "Rental Mortgage: $12K"])
    await ui.reload()
    await included.waitFor()
    expect(await included.isChecked()).toBe(false)
    expect(errors).toEqual([])
  }, 60000)

  it("the account editor offers every setting that applies to each account type", async () => {
    const { page: ui, errors } = await openDetachedPage()
    const row = ui.locator("#accountsList .account-row")
    const portfolio = ["allocationPreset", "contributionIncrease", "contributionIncreaseUnit", "customReturnMean", "customReturnStdDev", "customWithdrawalTaxRate", "monthlyContribution", "type"]
    const early = ["earlyWithdrawalPenalty", "seppMethod", "seppStartAge"]
    const basis = ["costBasis", "costBasisUnit"]
    const employer = ["annualSalary", "employerMatchCapRate", "employerMatchRate", "ruleOf55Active", "ruleOf55SeparationAge", "salaryColaRate"]
    const expected: Record<string, string[]> = {
      brokerage: [...portfolio, ...basis],
      savings: [...portfolio, ...basis],
      "traditional-401k": [...portfolio, ...early, ...employer],
      "roth-401k": [...portfolio, ...early, ...employer],
      "traditional-ira": [...portfolio, ...early],
      "roth-ira": [...portfolio, ...early, "rothBasis"],
      hsa: [...portfolio, "hsaCoverage", "hsaWithdrawalRestriction"],
      debt: ["mortgageBalanceAsOf", "mortgageBalanceAsOfDate", "mortgageExtraPrincipal", "mortgageInterestRate", "mortgageMonthlyPayment", "mortgagePaymentInExpenses", "type"],
    }
    for (const [type, fields] of Object.entries(expected)) {
      await row.locator("select[data-field='type']").selectOption(type)
      await waitIdle(ui)
      const visible = await row.evaluate((el) =>
        [...new Set([...el.querySelectorAll<HTMLElement>("[data-field]")].filter((field) => field.offsetParent !== null).map((field) => field.dataset.field))].sort(),
      )
      expect([type, visible]).toEqual([type, [...fields].sort()])
    }
    expect(errors).toEqual([])
  }, 60000)

  describe("plan files", () => {
    const readDraft = (ui: Page) => ui.evaluate(() => JSON.parse(localStorage.getItem("runway.detachedMode.draft.v1") ?? "null") as { accounts: Record<string, unknown>[]; transactions: unknown; dashboard: Record<string, unknown> } | null)
    const load = (ui: Page, content: string) => ui.locator("#loadPlanPicker").setInputFiles({ name: "plan.json", mimeType: "application/json", buffer: Buffer.from(content) })
    const planFile = (plan: object, extra: object = {}) => JSON.stringify({ format: "runway-plan", version: 1, plan, ...extra })
    const example = { dashboard: { birthDate: "1980-01-01", retirementAges: [60], fileModeAnnualExpense: 40000_00 }, accounts: [{ id: "x", name: "From file", balance: 300000_00, type: "brokerage", costBasis: 100000_00 }] }

    it("a downloaded plan restores everything in a browser that has never seen it", async () => {
      const { page: ui } = await openDetachedPage()
      await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
      const today = new Date().toISOString().slice(0, 10)
      await importViaModal(ui, { accountsCsv: "name,balance\nMy brokerage,250000.00\n", transactionsCsv: `Date,Category_Group,Category,Amount\n${today},Bills,Rent,-1500.00\n` })
      await expect.poll(() => ui.locator("#transactionsChip").textContent(), { timeout: 15000 }).toContain("transactions.csv")
      await waitIdle(ui)
      await ui.locator("#planToAge").fill("88")
      await ui.locator("#planToAge").press("Tab")
      await expect.poll(async () => (await readDraft(ui))?.dashboard["planToAge"], { timeout: 15000 }).toBe(88)
      const original = await readDraft(ui)
      const [download] = await Promise.all([ui.waitForEvent("download"), ui.locator("#downloadPlanBtn").click()])
      expect(download.suggestedFilename()).toMatch(/^runway-plan-\d{4}-\d\d-\d\d\.json$/)
      const saved = join(dir, "plan.json")
      await download.saveAs(saved)

      const fresh = await (await (browser as Browser).newContext()).newPage()
      const errors: string[] = []
      fresh.on("pageerror", (error) => errors.push(error.message))
      fresh.on("dialog", (dialog) => void dialog.accept())
      await fresh.goto((server as RunningServer).url)
      await fresh.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
      await fresh.locator("#loadPlanPicker").setInputFiles(saved)
      await expect.poll(() => fresh.locator("#transactionsChip").textContent(), { timeout: 15000 }).toContain("transactions.csv")
      expect(await fresh.locator("#planToAge").inputValue()).toBe("88")
      expect(await fresh.locator("#accountsList").textContent()).toContain("My brokerage")
      const withoutIds = (draft: Awaited<ReturnType<typeof readDraft>>) => ({ ...draft, accounts: draft?.accounts.map((account) => ({ ...account, id: null })) })
      expect(withoutIds(await readDraft(fresh))).toEqual(withoutIds(original))
      expect(errors).toEqual([])
      await fresh.context().close()
    }, 90000)

    it("a file it can't use, or a declined replacement, leaves the current plan alone", async () => {
      const { page: ui, errors } = await openDetachedPage()
      await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
      const topError = () => ui.locator("#topError").textContent()
      for (const [content, message] of [
        ["not json", "isn't a plan file"],
        [JSON.stringify({ accounts: [] }), "isn't a plan file"],
        [planFile(example, { version: 99 }), "newer version"],
        [planFile({ ...example, accounts: [{ ...example.accounts[0], type: "no-such-type" }] }), "no-such-type"],
      ] as const) {
        await load(ui, content)
        await expect.poll(topError, { timeout: 15000 }).toContain(message)
      }
      ui.once("dialog", (dialog) => void dialog.dismiss())
      const asked = ui.waitForEvent("dialog")
      await load(ui, planFile(example))
      expect((await asked).message()).toContain("plan.json")
      await waitIdle(ui)
      expect(await ui.locator("#accountsList").textContent()).toContain("Example brokerage")
      expect(await readDraft(ui)).toBeNull()
      expect(errors).toEqual([])
    }, 60000)

    it("a tampered file can't run anything or break out of a field", async () => {
      const { page: ui, errors } = await openDetachedPage()
      await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
      ui.on("dialog", (dialog) => void dialog.accept())
      const bad = `"'><img src=x onerror="window.pwned=1">`
      const today = new Date().toISOString().slice(0, 10)
      await load(
        ui,
        planFile({
          dashboard: {
            ...example.dashboard,
            socialSecurityStreams: [{ id: bad, label: bad, birthDate: null, claimingAge: 67, monthlyAt62: null, monthlyAt67: 1000_00, monthlyAt70: null }],
            otherIncomeStreams: [{ id: bad, label: bad, startAge: 65, monthlyAmount: 100_00, customWithdrawalTaxRate: null }],
            expenseAdjustments: [{ id: bad, name: bad, annualAmount: 1000_00, startAge: 50, endAge: null, inflate: true }],
          },
          accounts: [{ ...example.accounts[0], id: bad, name: bad }, { id: bad, name: "IRA", balance: 1000_00, type: "traditional-ira", accessAge: bad }, { id: bad, name: "Loan", balance: -1000_00, type: "debt", mortgageBalanceAsOfDate: bad }],
          accountsSource: { fileName: bad, lastLoadedAt: bad },
          transactions: { fileName: bad, content: `Date,Category_Group,Category,Amount\n${today},<img src=x onerror=window.pwned=1>,<img src=x onerror=window.pwned=1>,-1500.00\n`, lastLoadedAt: today },
        }),
      )
      await expect.poll(() => ui.locator(".ss-stream-row").count(), { timeout: 15000 }).toBe(1)
      expect(await ui.locator(".ss-label").inputValue()).toBe(bad)
      expect(await ui.locator("#accountsList .account-row").count()).toBe(3)
      await expect.poll(() => ui.locator("#expenseCategoryPicker").textContent(), { timeout: 15000 }).toContain("<img")
      expect(await ui.locator("img").count()).toBe(0)
      expect(await ui.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
      expect(errors).toEqual([])
    }, 60000)
  })

  it("the charts' age labels never overlap when the first age is right next to a round one", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    await ui.evaluate(() => {
      const dashboard = { birthDate: `${new Date().getUTCFullYear() - 49}-01-01`, retirementAges: [60], planToAge: 101, fileModeAnnualExpense: 20000_00 }
      localStorage.setItem("runway.detachedMode.draft.v1", JSON.stringify({ dashboard, accounts: [{ id: "a", name: "Brokerage", balance: 2_000_000_00, type: "brokerage" }] }))
    })
    await ui.reload()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    const charts = await ui.locator("#checkResult .bridge-chart").evaluateAll((els) =>
      els.map((el) =>
        [...el.querySelectorAll('.bridge-axis-label[text-anchor="middle"]')].map((label) => {
          const { left, right } = label.getBoundingClientRect()
          return { age: label.textContent, left, right }
        }),
      ),
    )
    expect(charts).toHaveLength(2)
    for (const labels of charts) {
      expect([labels[0]?.age, labels.at(-1)?.age]).toEqual(["49", "101"])
      labels.slice(1).forEach((label, index) => expect(label.left).toBeGreaterThan((labels[index]?.right ?? 0) + 2))
    }
    expect(errors).toEqual([])
  }, 60000)

  it("a cost basis can be entered for a taxable account only, says what it means, and survives a reload", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    const row = ui.locator("#accountsList .account-row") // the example: $100,000 in a brokerage account
    const basis = row.locator("input[data-field='costBasis']")
    expect(await row.textContent()).toContain("Tax applies to the whole withdrawal")
    await basis.fill("60000")
    await basis.press("Tab")
    await expect.poll(() => row.textContent(), { timeout: 15000 }).toContain("About 40% of this account is gains")

    await ui.reload()
    await basis.waitFor()
    expect(await basis.inputValue()).toBe("60,000.00")

    const unit = row.locator("select[data-field='costBasisUnit']")
    await unit.selectOption("rate")
    await expect.poll(() => basis.inputValue(), { timeout: 15000 }).toBe("60")
    await basis.fill("75")
    await basis.press("Tab")
    await expect.poll(() => row.textContent(), { timeout: 15000 }).toContain("About 25% of this account is gains")
    await unit.selectOption("amount")
    await expect.poll(() => basis.inputValue(), { timeout: 15000 }).toBe("75,000.00")
    await waitIdle(ui)
    await row.locator("select[data-field='type']").selectOption("roth-ira")
    await expect.poll(() => basis.count(), { timeout: 15000 }).toBe(0)
    expect(errors).toEqual([])
  }, 60000)

  it("a contribution's annual increase starts at the inflation default, switches between % and $, and survives a reload", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    const row = ui.locator("#accountsList .account-row", { hasText: "Example brokerage" })
    const value = row.locator("input[data-field='contributionIncrease']")
    const unit = row.locator("select[data-field='contributionIncreaseUnit']")
    expect(await value.isDisabled()).toBe(true) // nothing to increase yet
    expect(await value.inputValue()).toBe("3")

    await row.locator("input[data-field='monthlyContribution']").fill("500")
    await row.locator("input[data-field='monthlyContribution']").press("Tab")
    await waitIdle(ui)
    await expect.poll(() => value.isDisabled(), { timeout: 15000 }).toBe(false)

    await unit.selectOption("amount") // 3% of $500
    await expect.poll(() => value.inputValue(), { timeout: 15000 }).toBe("15.00")
    await value.fill("25")
    await value.press("Tab")
    await waitIdle(ui)

    await ui.reload()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    expect(await unit.inputValue()).toBe("amount")
    expect(await value.inputValue()).toBe("25.00")

    await unit.selectOption("rate")
    await expect.poll(() => value.inputValue(), { timeout: 15000 }).toBe("5")
    expect(errors).toEqual([])
  }, 60000)

  it("boots directly into a complete, working example -- no setup needed, real Bridge/Monte Carlo content immediately", async () => {
    const { page: ui, errors } = await openDetachedPage()
    // No field-filling, no account-adding -- this is the page exactly as a first-time visitor
    // with an empty browser sees it. Detached mode has no server-side fallback for a missing birth
    // date the way file mode's own annual-expense figure has (see requirePlan), so without a seeded
    // example this would show an error, not a working tool -- see defaultDetachedDraft's own doc
    // comment for why that matters specifically for this mode.
    await expect.poll(async () => (await ui.locator("#checkResult").textContent()) ?? "", { timeout: 20000 }).toContain("Monte Carlo")
    expect(await ui.locator("#birthDate").inputValue()).toBe("1986-01-01")
    expect(await ui.locator("#retireAges").inputValue()).toBe("65")
    expect(await ui.locator("#fileModeAnnualExpense").inputValue()).toContain("50,000.00")
    expect(await ui.locator("#accountCountHint").textContent()).toBe("1 open accounts")
    expect(await ui.locator("#accountsList").textContent()).toContain("Example brokerage")
    expect(await ui.locator("#checkResult").textContent()).toContain("Bridge")
    // The chips read "using the example/nothing imported" until something real is imported (2026-
    // 09-22, per the user's own "the chips should indicate that" request) -- never a real filename
    // for data that was never actually uploaded.
    expect(await ui.locator("#dataSourceChip").textContent()).toContain("example data")
    expect(await ui.locator("#transactionsChip").textContent()).toContain("none imported")
    expect(errors).toEqual([])
  }, 60000)

  it("doesn't get stuck on an error banner if the detached check response beats STATE's own load", async () => {
    server = await startAppServer({
      sessionPath: join(dir, "session.json"),
      dataSourceSessionPath: join(dir, "data-source.json"),
      configPath: join(dir, "config.json"),
      irsLimitsPath: join(dir, "irs-limits.json"),
      federalTaxBracketsPath: join(dir, "federal-tax-brackets.json"),
      irsLifeExpectancyPath: join(dir, "irs-life-expectancy.json"),
      federalPovertyGuidelinesPath: join(dir, "federal-poverty-guidelines.json"),
      uiDir: UI_DIR,
      mode: "detached",
    })
    const opened = await (browser as Browser).newPage({ viewport: { width: 1400, height: 1000 } })
    page = opened
    const errors: string[] = []
    opened.on("pageerror", (error) => errors.push(error.message))
    await opened.addInitScript(() => {
      localStorage.setItem(
        "runway.detachedMode.draft.v1",
        JSON.stringify({ dashboard: { birthDate: "1986-01-01", retirementAges: [65], fileModeAnnualExpense: 50000_00, medicareAge: 65 } }),
      )
    })
    // Both requests go out in parallel at boot, so either can land first. Holding STATE's until the
    // check's has landed forces the losing order instead of depending on timing.
    const checkLanded = opened.waitForResponse("**/api/retirement/detached/check")
    await opened.route("**/api/retirement/detached/state", async (route) => {
      await (await checkLanded).finished()
      await new Promise((resolve) => setTimeout(resolve, 250))
      await route.continue()
    })
    await opened.goto(server.url)
    await opened.waitForSelector("#page-retirement.active", { timeout: 10000 })
    await expect.poll(async () => (await opened.locator("#checkResult").textContent()) ?? "", { timeout: 20000 }).toContain("Monte Carlo")
    // Drawn from STATE, not from the check response -- proves the chart waited for it.
    expect(await opened.locator("#checkResult").textContent()).toContain("Medicare")
    expect(await opened.locator("#topError").isHidden()).toBe(true)
    expect(errors).toEqual([])
  }, 60000)

  it("Simulation Settings shows the defaults in use, and a cleared field goes back to its default", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })
    const values = () =>
      ui.evaluate(() =>
        Object.fromEntries(
          [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-section="simulation-settings"] :is(input, select)')].map((el) => [el.id, el.value]),
        ),
      )
    expect(await values()).toMatchObject({
      mcWithdrawalStrategy: "proportional",
      mcMinimumWithdrawal: "0.00",
      mcWithdrawalRuleType: "none",
      wrProsperityTriggerPct: "20",
      wrConsecutiveYears: "3",
      mcReturnModel: "normal",
      mcTaxModel: "flat",
      mcInflationMean: "3",
      mcInflationStdDev: "2",
      mcSimulationCount: "5000",
    })
    expect(Object.values(await values())).not.toContain("")
    // Nothing to show history from without a live Actual connection.
    expect(await ui.locator("#chartHistoryYearsField").isHidden()).toBe(true)
    expect(await ui.locator('[data-section="simulation-settings"]').innerHTML()).not.toContain("not entered")

    await ui.locator('[data-section="simulation-settings"] .card-fold-toggle').click()
    for (const typed of ["4.5", ""]) {
      await ui.locator("#mcInflationMean").fill(typed)
      await ui.locator("#mcInflationMean").press("Tab")
      await waitIdle(ui)
      expect(await ui.locator("#mcInflationMean").inputValue()).toBe(typed || "3")
    }
    expect(errors).toEqual([])
  }, 60000)

  it("still shows a clear inline error (not a blank/broken result) if birth date is cleared", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 }) // the example's own boot-time result
    await ui.locator("#birthDate").fill("")
    await ui.locator("#birthDate").press("Tab")
    // The refresh this test is waiting for is now deferred for as long as ANY entry box stays
    // focused, with no cap (issue: chart shouldn't flash while still mid-edit) -- Tab alone just
    // moves focus to the NEXT field, which is still an entry box, so an explicit blur here is what
    // actually signals "done editing," the same way a real user clicking away from the form would.
    await ui.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await ui.waitForSelector("#checkResult .empty-note", { timeout: 20000 })
    expect(await ui.locator("#checkResult").textContent()).toContain("birth date")
    expect(errors).toEqual([])
  }, 60000)

  it("the plan fields and account list survive a reload -- mirrored to localStorage, never the server", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await fillPlanFields(ui)

    await ui.locator("#newAccountName").fill("Savings")
    await ui.locator("#newAccountBalance").fill("20000")
    await ui.locator("#addAccountBtn").click()
    await ui.waitForFunction(() => document.querySelector("#accountsList")?.textContent?.includes("Savings") ?? false)
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })

    await ui.reload()
    await ui.waitForSelector("#page-retirement.active", { timeout: 10000 })
    await ui.waitForFunction(() => document.querySelector("#accountsList")?.textContent?.includes("Savings") ?? false)
    expect(await ui.locator("#birthDate").inputValue()).toBe("1975-01-01")
    expect(await ui.locator("#retireAges").inputValue()).toBe("55")
    expect(await ui.locator("#planToAge").inputValue()).toBe("90")
    expect(await ui.locator("#fileModeAnnualExpense").inputValue()).toContain("40,000.00")
    expect(errors).toEqual([])
  }, 60000)

  it("the Plan card's two columns stay equal width at a mobile viewport (issue #71)", async () => {
    // A bare 1fr grid column floors at its own content's min-content width -- the native date
    // picker control (#birthDate) has a wider intrinsic minimum than a plain text input
    // (#retireAges), which used to skew BOTH columns for every row in the grid, not just this one.
    // Needs the real iPhone 13 device profile (isMobile/hasTouch), not just a narrow viewport --
    // that's what actually triggers the browser's touch-sized native date-input control the bug
    // depends on; a plain desktop-mode viewport never shows the width gap at all.
    const { page: ui, errors } = await openDetachedPage(devices["iPhone 13"])
    const birthDateBox = await ui.locator("#birthDate").boundingBox()
    const retireAgesBox = await ui.locator("#retireAges").boundingBox()
    const planToAgeBox = await ui.locator("#planToAge").boundingBox()
    expect(Math.abs((birthDateBox?.width ?? 0) - (retireAgesBox?.width ?? 0))).toBeLessThan(2)
    expect(Math.abs((birthDateBox?.width ?? 0) - (planToAgeBox?.width ?? 0))).toBeLessThan(2)
    expect(errors).toEqual([])
  }, 60000)

  it("the header reflows instead of needing horizontal scroll, and a long card-head hint wraps onto its own line instead of breaking the title (issue #70)", async () => {
    const { page: ui, errors } = await openDetachedPage(devices["iPhone 13"])

    const topbarOverflow = await ui.evaluate(() => {
      const el = document.querySelector(".topbar")!
      return el.scrollWidth - el.clientWidth
    })
    expect(topbarOverflow).toBe(0)
    const viewport = ui.viewportSize()
    const privacyToggleBox = await ui.locator("#privacyToggle").boundingBox()
    expect((privacyToggleBox?.x ?? Infinity) + (privacyToggleBox?.width ?? 0)).toBeLessThanOrEqual(viewport?.width ?? 0)

    // "Retirement income" (title) beside a hint long enough that the two together don't fit on one
    // line -- the title used to shrink and wrap mid-word ("Retirement" / "income" on separate
    // lines) right along with the hint; it should now stay on its own single line regardless; the
    // hint instead wraps as a whole onto its own line below.
    const titleBox = await ui.locator('[data-section="retirement-income"] .card-head-title').boundingBox()
    expect(titleBox?.height ?? Infinity).toBeLessThan(28)
    expect(errors).toEqual([])
  }, 60000)

  it("the chart zoom button is disabled in narrow portrait and live-reenables on rotation to landscape (issue #69)", async () => {
    // iOS Safari has no Screen Orientation Lock API support at all, so the zoom modal's own
    // side-by-side layout (a fixed-320px findings column alone, see .chart-zoom-findings-col)
    // can't be forced into landscape -- disabling it in narrow portrait is the fallback, rather
    // than opening into a squished, barely-readable modal.
    const { page: ui, errors } = await openDetachedPage(devices["iPhone 13"])
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })

    expect(await ui.locator("#chartZoomOpenBtn").isDisabled()).toBe(true)
    expect(await ui.locator("#chartZoomOpenBtn").getAttribute("title")).toContain("Rotate your device")
    await ui.locator("#chartZoomOpenBtn").click({ force: true })
    await ui.waitForTimeout(200)
    expect(await ui.locator("#chartZoomBackdrop").isHidden()).toBe(true)

    // Rotate to landscape (swap width/height, same as a real device rotation) -- the button should
    // re-enable live, with no reload, and zoom should now actually open.
    await ui.setViewportSize({ width: 844, height: 390 })
    await expect.poll(() => ui.locator("#chartZoomOpenBtn").isDisabled(), { timeout: 15000 }).toBe(false)
    expect(await ui.locator("#chartZoomOpenBtn").getAttribute("title")).toBe("Zoom in")
    await ui.locator("#chartZoomOpenBtn").click()
    await expect.poll(() => ui.locator("#chartZoomBackdrop").isHidden(), { timeout: 15000 }).toBe(false)
    expect(errors).toEqual([])
  }, 60000)

  it("the header chip reopens the same shared import modal file mode uses, with no Actual-vs-file choice to make", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.locator("#dataSourceChip").click()
    await ui.waitForSelector("#loginBackdrop.open")
    expect(await ui.locator("#loginTitle").textContent()).toBe("Import accounts / transactions")
    expect(await ui.locator("#dataSourceModeField").isHidden()).toBe(true)
    expect(await ui.locator("#loginModalClose").isVisible()).toBe(true) // cancelable -- there's always something to fall back to
    expect(await ui.locator("#fileFields").isHidden()).toBe(false)
    expect(errors).toEqual([])
  }, 60000)

  it("importing accounts and a transactions file together replaces the example, switches to Transactions file, and it survives a reload", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")

    const recentDate = new Date().toISOString().slice(0, 10)
    await importViaModal(ui, {
      accountsCsv: "name,balance\nImported Brokerage,75000.00\nImported Savings,15000.00\n",
      transactionsCsv: `Date,Category_Group,Category,Amount\n${recentDate},Bills,Rent,-1500.00\n`,
    })
    // REPLACES the seeded example, not appended to it -- same "starting fresh" semantics as file
    // mode's own accounts-file import.
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "2 open accounts")
    expect(await ui.locator("#accountsList").textContent()).not.toContain("Example brokerage")
    expect(await ui.locator("#accountsList").textContent()).toContain("Imported Brokerage")
    expect(await ui.locator("#accountsList").textContent()).toContain("Imported Savings")
    // Same "match what was just done" behavior as file mode's own combined import -- a bundled
    // transactions file becomes the active expense source immediately, not left on Manual.
    await expect.poll(() => ui.locator("#fileModeSpendSourceTransactions").isChecked(), { timeout: 15000 }).toBe(true)
    // The chips now name the real files, not "example data"/"none imported" any more.
    expect(await ui.locator("#dataSourceChip").textContent()).toContain("accounts.csv")
    expect(await ui.locator("#transactionsChip").textContent()).toContain("transactions.csv")
    // Real category groups derived from the transactions file, same as file mode's own picker.
    await expect.poll(() => ui.locator("#expenseCategoryPicker").textContent(), { timeout: 15000 }).toContain("Rent")
    await ui.waitForSelector("#checkResult .findings-group", { timeout: 20000 })

    await ui.reload()
    await ui.waitForSelector("#page-retirement.active", { timeout: 10000 })
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "2 open accounts")
    expect(await ui.locator("#accountsList").textContent()).toContain("Imported Brokerage")
    expect(await ui.locator("#fileModeSpendSourceTransactions").isChecked()).toBe(true)
    expect(await ui.locator("#dataSourceChip").textContent()).toContain("accounts.csv")
    expect(errors).toEqual([])
  }, 60000)

  it("shows an inline error in the modal for a malformed accounts file, without touching anything", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")

    await importViaModal(ui, { accountsCsv: "not,the,right,header\n" })
    await ui.waitForSelector("#loginError:not([hidden])")
    expect(await ui.locator("#loginError").textContent()).toContain("name,balance")
    // The modal itself stays open (a failed submit doesn't silently close it), and the seeded
    // example is still exactly what it was -- a failed import doesn't half-apply.
    expect(await ui.locator("#loginBackdrop").isHidden()).toBe(false)
    expect(await ui.locator("#accountCountHint").textContent()).toBe("1 open accounts")
    expect(await ui.locator("#accountsList").textContent()).toContain("Example brokerage")
    expect(await ui.locator("#dataSourceChip").textContent()).toContain("example data")
    expect(errors).toEqual([])
  }, 60000)

  it("removing an account drops it from the list and from what a reload restores, leaving the seeded example alone", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")

    // Named to not collide (Playwright's hasText is case-insensitive) with the seeded example
    // account -- "Example brokerage" -- already present here, see defaultDetachedDraft.
    await ui.locator("#newAccountName").fill("New Account")
    await ui.locator("#newAccountBalance").fill("500000")
    await ui.locator("#addAccountBtn").click()
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "2 open accounts")

    await ui.locator("#accountsList .account-row", { hasText: "New Account" }).locator("[data-remove-account]").click()
    // "no longer contains New Account" alone is a weak wait condition here -- it's also trivially
    // true the instant loadState() sets its own "Loading accounts…" placeholder, well before the
    // real post-removal state has actually loaded and rendered. #accountCountHint is written only
    // by renderSummary() (inside the real render(), never the placeholder), so waiting for its
    // exact expected text is the positive, unambiguous signal that the removal really landed.
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")
    expect(await ui.locator("#accountsList").textContent()).not.toContain("New Account")
    expect(await ui.locator("#accountsList").textContent()).toContain("Example brokerage")

    await ui.reload()
    await ui.waitForSelector("#page-retirement.active", { timeout: 10000 })
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")
    expect(await ui.locator("#accountsList").textContent()).not.toContain("New Account")
    expect(errors).toEqual([])
  }, 60000)

  it("\"Clear my data\" (the logout icon) resets to the same seeded example, with no reload, and nothing custom left for a later visit to restore", async () => {
    const { page: ui, errors } = await openDetachedPage()
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")
    await fillPlanFields(ui)
    await ui.locator("#newAccountName").fill("New Account")
    await ui.locator("#newAccountBalance").fill("500000")
    await ui.locator("#addAccountBtn").click()
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "2 open accounts")

    // Declining the prompt keeps everything.
    const draft = () => ui.evaluate(() => localStorage.getItem("runway.detachedMode.draft.v1"))
    const before = await draft()
    const prompts: string[] = []
    ui.once("dialog", (dialog) => {
      prompts.push(dialog.message())
      void dialog.dismiss()
    })
    await ui.locator("#logoutBtn").click()
    expect(prompts).toEqual([expect.stringContaining("Download plan")])
    expect(await draft()).toBe(before)
    expect(await ui.locator("#accountsList").textContent()).toContain("New Account")

    ui.once("dialog", (dialog) => void dialog.accept())
    await ui.locator("#logoutBtn").click()
    // Resets to the SAME seeded example defaultDetachedDraft() provides everywhere else -- not a
    // blank state (see its own doc comment) -- so #accountCountHint back to exactly 1 is the
    // positive, unambiguous signal the real cleared-and-reseeded render actually landed, not
    // merely "New Account is gone," which is also true of the loadState() placeholder shown well
    // before the clear actually lands.
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")
    // Still on the same page -- no navigation, no whole-page reload (there's nowhere else to go).
    expect(await ui.locator("#page-retirement").isVisible()).toBe(true)
    expect(await ui.locator("#accountsList").textContent()).not.toContain("New Account")
    expect(await ui.locator("#accountsList").textContent()).toContain("Example brokerage")
    expect(await ui.locator("#birthDate").inputValue()).toBe("1986-01-01")
    expect(await ui.locator("#dataSourceChip").textContent()).toContain("example data")
    expect(await ui.locator("#transactionsChip").textContent()).toContain("none imported")

    await ui.reload()
    await ui.waitForSelector("#page-retirement.active", { timeout: 10000 })
    await ui.waitForFunction(() => document.querySelector("#accountCountHint")?.textContent === "1 open accounts")
    expect(await ui.locator("#accountsList").textContent()).not.toContain("New Account")
    expect(await ui.locator("#birthDate").inputValue()).toBe("1986-01-01")
    expect(errors).toEqual([])
  }, 60000)
})
