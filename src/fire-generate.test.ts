import { loadFederalPovertyGuidelines } from "./federal-poverty-guidelines.ts"
import { loadFederalTaxBrackets } from "./federal-tax-brackets.ts"
import { afterEach, describe, expect, it, vi } from "vitest"

import { annualSpendFromTransactions, checkDashboard, projectMonthlyExpense } from "./fire-generate.ts"
import type { CheckOptions } from "./fire-generate.ts"
import { categoryIdFromName, fileAccountDataSource } from "./file-account-data-source.ts"
import type { FileTransactionRow } from "./file-account-data-source.ts"
import { actualAccountDataSource } from "./account-data-source.ts"
import { classifyAccounts } from "./fire-accounts.ts"
import { DEFAULT_MONTE_CARLO_ASSUMPTIONS } from "./fire-dashboard.ts"
import type { ActualConfig } from "./actual-helpers.ts"

// checkDashboard itself has no other direct unit tests (it's otherwise only exercised indirectly
// through app-server.test.ts's HTTP-level boot() helper) -- this file exists specifically to cover
// the AccountDataSource seam (issue #33/#34/#35): a file-backed check with no Actual connection at
// all (actualConfig: null, the real file-mode shape as of the 2026-09-21 redesign -- see
// checkDashboard's own doc comment) alongside the Actual-backed regression check below.

const actualConfig: ActualConfig = { baseUrl: "https://actual.test/v1", budgetId: "budget-1", apiKey: "secret-key" }
const realFetch = globalThis.fetch

const baseOptions: CheckOptions = {
  currentAge: 55,
  birthYear: null,
  retirementAges: [55],
  planToAge: 85,
  incomeStreams: [],
  monteCarloAssumptions: DEFAULT_MONTE_CARLO_ASSUMPTIONS,
  chartHistoryYears: 5,
  crossoverExpenseCategoryIds: null,
  expenseAdjustmentFactor: 1,
  spendHistoryMonths: 12,
  expenseProjectionType: "mean",
  filingStatus: null,
  federalTaxBrackets: null,
  householdSize: null,
  federalPovertyGuidelines: null,
  acaTargetPctFpl: null,
  medicareAge: null,
  acaFloorPctFpl: null,
  irsLifeExpectancy: null,
  expenseAdjustments: [],
  fileModeSpend: null,
}

describe("checkDashboard in file mode (actualConfig: null)", () => {
  // Deliberately NO fetch stub in this describe block -- file mode (issue #34/#35's follow-up,
  // 2026-09-21) makes no Actual calls at all (no dashboard-widget import, no category-groups
  // fetch), unlike the earlier #33/#34-era design this replaces, which still required a live Actual
  // connection even for a file-backed AccountDataSource (see checkDashboard's own doc comment on
  // the two things that change when actualConfig is null). An unexpected fetch call here would
  // throw (no stub installed), which is itself the regression check.
  it("runs a real Bridge/Monte Carlo check end to end from a CSV fixture, with no Actual API involved at all", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,500000.00\n401k,1000000.00\n")
    const rawAccounts = await dataSource.fetchAccounts()
    // in-app account editor works the same regardless of data source (issue #22's own resolved
    // design) -- classifyAccounts' heuristic runs on the file-sourced accounts exactly as it
    // would on Actual-sourced ones.
    const accounts = classifyAccounts(rawAccounts, { accounts: [] }, "1970-01-01", null)

    const result = await checkDashboard(null, dataSource, accounts, { ...baseOptions, fileModeSpend: { annualSpend: 50000_00, basis: null } })

    // $500,000 + $1,000,000 -- the exact figures the fixture file supplies, proving the balance
    // actually flowed through fetchAccountBalance rather than defaulting to 0/failing silently.
    expect(result.portfolioTotal).toBe(1_500_000_00)
    expect(result.annualSpend).toBe(50000_00)
    expect(result.bridgeResults).toHaveLength(1)
    expect((result.bridgeResults[0]?.accessibleAtRetirement ?? 0) + (result.bridgeResults[0]?.lockedAtRetirement ?? 0)).toBeGreaterThan(0)
    // No transaction ledger for a file source -- fetchAccountHistory always returns empty (see
    // its own doc comment), so there's nothing for the chart's lookback window to draw.
    expect(result.bridgeResults[0]?.history).toEqual([])
    expect(result.inflationMean).toBe(DEFAULT_MONTE_CARLO_ASSUMPTIONS.inflationMean)
  })

  it("counts Social Security and pensions toward MAGI in each year's own dollars, untaxed benefits included", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,2000000.00\n401k,1000000.00\n")
    const accounts = classifyAccounts(await dataSource.fetchAccounts(), { accounts: [] }, "1970-01-01", null)
    const options: CheckOptions = {
      ...baseOptions,
      incomeStreams: [
        { id: "ss", name: "Social Security", kind: "social-security", startAge: 62, annualAmount: 20000_00 },
        { id: "pension", name: "Pension", kind: "other", startAge: 60, annualAmount: 10000_00 },
      ],
      filingStatus: "marriedFilingJointly",
      federalTaxBrackets: loadFederalTaxBrackets(),
      householdSize: 2,
      federalPovertyGuidelines: loadFederalPovertyGuidelines(),
      acaTargetPctFpl: 300,
      medicareAge: 65,
      fileModeSpend: { annualSpend: 120000_00, basis: null },
    }
    const timeline = (await checkDashboard(null, dataSource, accounts, options)).bridgeResults[0]?.timeline ?? []
    const at = (age: number) => timeline.find((point) => point.age === age)
    const inflation = (DEFAULT_MONTE_CARLO_ASSUMPTIONS.inflationMean ?? 0) + 1
    // Whatever the withdrawals leave is the income: $10,000, then $30,000, of today's money.
    expect(((at(61)?.magi ?? 0) - (at(61)?.grossTaxDeferredWithdrawal ?? 0)) / (10000_00 * inflation ** 6)).toBeCloseTo(1, 4)
    expect(((at(63)?.magi ?? 0) - (at(63)?.grossTaxDeferredWithdrawal ?? 0)) / (30000_00 * inflation ** 8)).toBeCloseTo(1, 4)
    // And the withdrawals make room for it, rather than going over the target.
    expect(at(61)?.pctFPL).toBeCloseTo(300, 1)
    expect(at(63)?.pctFPL).toBeCloseTo(300, 1)
    // From Medicare age on, only MAGI is still worth showing.
    expect(at(64)?.pctFPL).toBeDefined()
    expect(at(65)?.pctFPL).toBeUndefined()
    expect(at(65)?.magi).toBeGreaterThan(0)
  })

  it("projects Bridge with the Inflation (mean) setting Monte Carlo runs with", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,500000.00\n")
    const accounts = classifyAccounts(await dataSource.fetchAccounts(), { accounts: [] }, "1970-01-01", null)
    const lastSpendAt = async (inflationMean: number) => {
      const result = await checkDashboard(null, dataSource, accounts, { ...baseOptions, monteCarloAssumptions: { ...DEFAULT_MONTE_CARLO_ASSUMPTIONS, inflationMean }, fileModeSpend: { annualSpend: 10000_00, basis: null } })
      return result.bridgeResults[0]?.timeline[10]?.projectedSpend
    }
    expect(await lastSpendAt(0)).toBeCloseTo(10000_00, 0)
    expect(await lastSpendAt(0.05)).toBeCloseTo(10000_00 * 1.05 ** 10, 0)
  })

  // Issue #67 -- earliestViableRetirementAge itself is already thoroughly covered, with exact
  // hand-worked arithmetic, in fire-analysis.test.ts; this just proves checkDashboard actually
  // wires it up from real DataSource-fetched account data rather than a stub/hardcoded value, same
  // "AccountDataSource seam" reasoning as this whole describe block (see its own doc comment above).
  it("surfaces a real, DataSource-driven earliestViableRetirementAge", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,2000000.00\n") // plenty to retire on right away
    const accounts = classifyAccounts(await dataSource.fetchAccounts(), { accounts: [] }, "1970-01-01", null)
    const result = await checkDashboard(null, dataSource, accounts, { ...baseOptions, fileModeSpend: { annualSpend: 1000_00, basis: null } }) // tiny spend
    expect(result.earliestViableRetirementAge).toBe(baseOptions.currentAge)
  })

  it("throws when fileModeSpend is missing -- there's nothing else it could fall back to", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,500000.00\n")
    const accounts = classifyAccounts(await dataSource.fetchAccounts(), { accounts: [] }, "1970-01-01", null)
    await expect(checkDashboard(null, dataSource, accounts, { ...baseOptions, fileModeSpend: null })).rejects.toThrow(/fileModeSpend is required/)
  })

  it("rejects a malformed fixture file with a clear error before ever reaching the simulation", () => {
    // Parsing is eager now (content is already in memory, no disk read to defer) -- the malformed
    // row throws right from construction, not from a later fetchAccounts() call.
    expect(() => fileAccountDataSource("bad.csv", "name,balance\nBrokerage,not-a-number\n")).toThrow(/isn't a valid dollar amount/)
  })

  // Issue #55: "Ensure that the 'Debt payoff' drop is being included in the projected expenses."
  // End to end from a debt account's own mortgage-payoff fields to checkDashboard's real bridge
  // result: the exact same debt account, same balance, differs only in whether the payoff fields are set,
  // and the version WITH them measurably extends the depletion age (confirmed live against the
  // real numbers below before writing this as a permanent regression test).
  it("a debt account's own payoff measurably extends the bridge depletion age, once its mortgage fields are set", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,600000.00\nMortgage,100000.00\n")
    const rawAccounts = await dataSource.fetchAccounts()
    const options = { ...baseOptions, currentAge: 65, retirementAges: [65], fileModeSpend: { annualSpend: 60000_00, basis: null } }

    const withoutPayoff = classifyAccounts(rawAccounts, { accounts: [{ match: "Mortgage", type: "debt" }] }, "1961-09-27", null)
    const without = await checkDashboard(null, dataSource, withoutPayoff, options)

    const withPayoff = classifyAccounts(
      rawAccounts,
      {
        accounts: [
          {
            match: "Mortgage",
            type: "debt",
            mortgageInterestRate: 0.05,
            mortgageMonthlyPayment: 2000_00,
            mortgageBalanceAsOfDate: "2026-09-27",
            mortgageBalanceAsOf: 100000_00,
          },
        ],
      },
      "1961-09-27",
      null,
    )
    const withPayoffResult = await checkDashboard(null, dataSource, withPayoff, options)

    expect(withPayoffResult.debtPayoffs).toHaveLength(1)
    expect(withPayoffResult.debtPayoffs[0]).toMatchObject({ accountName: "Mortgage", monthlyAmount: 2000_00 })
    const payoffAge = withPayoffResult.debtPayoffs[0]?.payoffAge as number
    // The depletion age only differs from the payoff onward -- before that, both scenarios draw
    // down identically (the debt account itself has no portfolio balance either way).
    const withoutDepletion = without.bridgeResults[0]?.depletionAge
    const withDepletion = withPayoffResult.bridgeResults[0]?.depletionAge
    expect(withoutDepletion).not.toBeNull()
    expect(withDepletion).not.toBeNull()
    expect(withDepletion as number).toBeGreaterThan(withoutDepletion as number)
    expect(payoffAge).toBeLessThan(withDepletion as number)
  })

  it("counts planned expense changes in today's expenses only once they've started", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,500000.00\n")
    const accounts = classifyAccounts(await dataSource.fetchAccounts(), { accounts: [] }, "1970-01-01", null)
    const change = (name: string, annualAmount: number, startAge: number, endAge: number | null) => ({ id: name, name, annualAmount, startAge, endAge, inflate: true })
    const expenseAdjustments = [change("Tuition", 5000_00, 50, 55), change("Downsize", -3000_00, 55, null), change("Travel", 9000_00, 56, null), change("Daycare", 8000_00, 40, 54)]
    const { currentExpenses, bridgeResults } = await checkDashboard(null, dataSource, accounts, { ...baseOptions, expenseAdjustments, fileModeSpend: { annualSpend: 60000_00, basis: null } })
    expect(currentExpenses).toEqual({ total: 62000_00, additions: [{ name: "Tuition", annualAmount: 5000_00 }, { name: "Downsize", annualAmount: -3000_00 }] })
    expect(bridgeResults[0]?.timeline[0]?.projectedSpend).toBe(currentExpenses.total)
  })

  it("reports each time MAGI goes over the ACA cliff, not just the first", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nTraditional IRA,5000000.00\n")
    const accounts = classifyAccounts(await dataSource.fetchAccounts(), { accounts: [] }, "1965-01-01", null)
    const splurge = (startAge: number, endAge: number) => ({ id: `s${startAge}`, name: "Splurge", annualAmount: 150_000_00, startAge, endAge, inflate: true })
    const { acaCliffCrossings } = await checkDashboard(null, dataSource, accounts, {
      ...baseOptions,
      currentAge: 60,
      retirementAges: [60],
      filingStatus: "single",
      householdSize: 1,
      medicareAge: 70,
      federalTaxBrackets: loadFederalTaxBrackets(),
      federalPovertyGuidelines: loadFederalPovertyGuidelines(),
      expenseAdjustments: [splurge(62, 63), splurge(66, 66)],
      fileModeSpend: { annualSpend: 30_000_00, basis: null },
    })
    expect(acaCliffCrossings.map((crossing) => [crossing.crossesAtAge, crossing.lastAgeOver])).toEqual([[62, 63], [66, 66]])
  })

  describe("a loan payment", () => {
    // $60,000 at 0%, $1,000/mo plus $1,000/mo extra principal in one case: payoff in 5 years (or 2.5).
    const run = async (loan: { mortgagePaymentInExpenses?: boolean; mortgageExtraPrincipal?: number } | null) => {
      const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,5000000.00\nMortgage,60000.00\n")
      const today = new Date().toISOString().slice(0, 10)
      const accounts = classifyAccounts(
        await dataSource.fetchAccounts(),
        {
          accounts: [
            { match: "Brokerage", type: "brokerage", customReturnMean: 0, customReturnStdDev: 0, customWithdrawalTaxRate: 0 },
            { match: "Mortgage", type: "debt", ...(loan && { mortgageInterestRate: 0, mortgageMonthlyPayment: 1000_00, mortgageBalanceAsOfDate: today, mortgageBalanceAsOf: 60000_00, ...loan }) },
          ],
        },
        "1970-01-01",
        null,
      )
      const monteCarloAssumptions = { ...DEFAULT_MONTE_CARLO_ASSUMPTIONS, inflationStdDev: 0, simulationCount: 10 }
      const result = await checkDashboard(null, dataSource, accounts, { ...baseOptions, monteCarloAssumptions, fileModeSpend: { annualSpend: 60000_00, basis: null } })
      const timeline = result.bridgeResults[0]?.timeline ?? []
      // The whole point of one shared model: with no randomness, both land on the same balance.
      timeline.slice(0, 15).forEach((point, year) => {
        expect(result.monteCarloResults[0]?.percentileBands[year]?.p50).toBeCloseTo(point.accessibleBalance, -2)
      })
      return { spend: timeline.map((point) => Math.round((point.projectedSpend ?? 0) / 100)), payoff: result.debtPayoffs[0], current: result.currentExpenses }
    }
    const inflated = (amount: number, year: number) => Math.round(amount * 1.03 ** year)

    it("already in expenses stays flat until payoff, then drops out", async () => {
      const { spend, payoff, current } = await run({})
      expect(current).toEqual({ total: 60000_00, additions: [] })
      expect(payoff).toMatchObject({ payoffAge: 60, monthlyAmount: 1000_00 })
      expect(spend[0]).toBe(60000)
      expect(spend[4]).toBe(inflated(48000, 4) + 12000)
      expect(spend[5]).toBe(inflated(48000, 5))
    })

    it("not in expenses is added on top until payoff, then stops", async () => {
      const { spend, current } = await run({ mortgagePaymentInExpenses: false })
      expect(current).toEqual({ total: 72000_00, additions: [{ name: "Mortgage", annualAmount: 12000_00 }] })
      expect(spend[0]).toBe(72000)
      expect(spend[4]).toBe(inflated(60000, 4) + 12000)
      expect(spend[5]).toBe(inflated(60000, 5))
    })

    it("counts extra principal only when it isn't already in expenses", async () => {
      expect((await run({ mortgagePaymentInExpenses: false, mortgageExtraPrincipal: 1000_00 })).payoff).toMatchObject({ payoffAge: 58, monthlyAmount: 2000_00 })
      expect((await run({ mortgageExtraPrincipal: 1000_00 })).payoff).toMatchObject({ monthlyAmount: 1000_00 })
    })

    it("changes nothing without payoff details", async () => {
      const { spend } = await run(null)
      expect(spend[5]).toBe(inflated(60000, 5))
    })
  })

  // Issue #59: "restrict HSA withdrawals to Medical expenses only." simulateBridge's own capping
  // mechanism is already proven in isolation (fire-analysis.test.ts's own "issue #59" tests), but
  // nothing end-to-end proved an HSA account's own hsaWithdrawalRestriction/hsaAnnualMedicalExpense
  // fields actually reach it through classifyAccounts -> checkDashboard's hsaWithdrawalCapAt. They
  // do: the SAME two accounts, differing only in whether the restriction is set, swing from "never
  // depletes within the plan" to "depletes a few years in" (confirmed live against the real numbers
  // below before writing this as a permanent regression test).
  it("an HSA's own withdrawal restriction measurably shortens the bridge runway, once its fields are set", async () => {
    const dataSource = fileAccountDataSource("accounts.csv", "name,balance\nBrokerage,1700.00\nHSA,2000000.00\n")
    const rawAccounts = await dataSource.fetchAccounts()
    const options = { ...baseOptions, currentAge: 65, retirementAges: [65], planToAge: 85, fileModeSpend: { annualSpend: 1000_00, basis: null } }

    const unrestricted = classifyAccounts(rawAccounts, { accounts: [{ match: "HSA", type: "hsa" }] }, "1961-09-27", null)
    const unrestrictedResult = await checkDashboard(null, dataSource, unrestricted, options)
    // The HSA's own $2,000,000 dwarfs the $1,700 brokerage -- pooled together, unrestricted, that
    // comfortably outlasts a 20-year plan at $1,000/yr.
    expect(unrestrictedResult.bridgeResults[0]?.depletionAge).toBeNull()

    const restricted = classifyAccounts(
      rawAccounts,
      { accounts: [{ match: "HSA", type: "hsa", hsaWithdrawalRestriction: "fixed", hsaAnnualMedicalExpense: 200_00 }] },
      "1961-09-27",
      null,
    )
    const restrictedResult = await checkDashboard(null, dataSource, restricted, options)
    // Capped at $200/yr, the HSA can only ever cover a fifth of the $1,000/yr need -- the $1,700
    // brokerage alone has to fund the other $800/yr, and depletes long before the plan's own
    // horizon despite the HSA's own enormous, but now mostly unusable, balance.
    expect(restrictedResult.bridgeResults[0]?.depletionAge).not.toBeNull()
    expect(restrictedResult.bridgeResults[0]?.depletionAge as number).toBeLessThan(85)
  })
})

// Dates relative to "now" (not hardcoded) -- the trailing window itself is anchored to the real
// current month (see annualSpendFromTransactions's own doc comment), so a fixed date would drift
// out of the window over time and make these tests flaky.
function monthsAgo(n: number): string {
  const d = new Date()
  d.setUTCDate(1) // the 31st of a shorter month would roll into the next one
  d.setUTCMonth(d.getUTCMonth() - n)
  return d.toISOString().slice(0, 10)
}

describe("projectMonthlyExpense", () => {
  it("mean is the plain average", () => {
    expect(projectMonthlyExpense([100, 200, 300], "mean")).toBe(200)
  })

  it("median: odd length picks the middle value, even length averages the two middle values", () => {
    expect(projectMonthlyExpense([300, 100, 200], "median")).toBe(200)
    expect(projectMonthlyExpense([100, 200, 300, 400], "median")).toBe(250)
  })

  it("hampel filters a real outlier out before taking the median, but leaves a tight cluster alone", () => {
    expect(projectMonthlyExpense([1800, 2000, 2200, 1900, 50000], "hampel")).toBe(1950)
    expect(projectMonthlyExpense([100, 100, 100], "hampel")).toBe(100)
  })

  it("returns 0 for an empty array, regardless of type", () => {
    expect(projectMonthlyExpense([], "mean")).toBe(0)
    expect(projectMonthlyExpense([], "median")).toBe(0)
    expect(projectMonthlyExpense([], "hampel")).toBe(0)
  })

  it("returns the single value as-is for a one-element array, regardless of type", () => {
    expect(projectMonthlyExpense([500], "mean")).toBe(500)
    expect(projectMonthlyExpense([500], "median")).toBe(500)
    expect(projectMonthlyExpense([500], "hampel")).toBe(500)
  })
})

describe("annualSpendFromTransactions", () => {
  it("sums outflow rows within the trailing window, annualized", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1500_00 },
      { date: monthsAgo(2), categoryGroup: "Bills", category: "Rent", amount: -1500_00 },
    ]
    // $3,000 spent over a 3-month trailing window -> $1,000/mo average -> $12,000/yr.
    const { annualSpend, basis } = annualSpendFromTransactions(rows, 3, 1, null)
    expect(annualSpend).toBe(12000_00)
    expect(basis).toContain("trailing 3 months")
  })

  it("excludes rows outside the trailing window", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 },
      { date: monthsAgo(13), categoryGroup: "Bills", category: "Rent", amount: -1000_00 }, // outside a 12-month window
    ]
    const { annualSpend } = annualSpendFromTransactions(rows, 12, 1, null)
    expect(annualSpend).toBe(1000_00)
  })

  it("excludes Income-group rows (case-insensitive), even though they're positive amounts already", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "income", category: "Paycheck", amount: 5000_00 },
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 },
    ]
    const { annualSpend } = annualSpendFromTransactions(rows, 1, 1, null)
    expect(annualSpend).toBe(12000_00)
  })

  // Regression (2026-09-21): an earlier version discarded positive rows outright instead of
  // netting them, overcounting a real household's spend once refunds/returns were
  // added back correctly (found comparing against Actual's own live "spent" figure for the same
  // data).
  it("nets a positive (refund/return) row against the same category's own outflows, rather than discarding it", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: 200_00 }, // a partial refund
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 },
    ]
    const { annualSpend } = annualSpendFromTransactions(rows, 1, 1, null)
    // Net $800 spent this month -> $9,600/yr, not $12,000 (the refund isn't just discarded).
    expect(annualSpend).toBe(9600_00)
  })

  it("returns annualSpend 0 (not negative) when refunds net out to more than the outflows in the window", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: 1000_00 }, // a big refund
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -200_00 },
    ]
    expect(annualSpendFromTransactions(rows, 1, 1, null)).toEqual({ annualSpend: 0, basis: null })
  })

  it("applies the adjustment factor, and names it in the basis", () => {
    const rows: FileTransactionRow[] = [{ date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 }]
    const { annualSpend, basis } = annualSpendFromTransactions(rows, 1, 1.1, null)
    expect(annualSpend).toBe(Math.round(1000_00 * 12 * 1.1))
    expect(basis).toContain("110%")
  })

  it("returns annualSpend 0 with a null basis when nothing qualifies -- the caller falls back to the manual figure", () => {
    const rows: FileTransactionRow[] = [{ date: monthsAgo(1), categoryGroup: "income", category: "Paycheck", amount: 5000_00 }]
    expect(annualSpendFromTransactions(rows, 1, 1, null)).toEqual({ annualSpend: 0, basis: null })
  })

  // Regression (2026-09-21): a real export's transfers (between the person's own accounts) and
  // split-transaction parent rows both carry an empty Category_Group/Category -- these are NOT
  // spend, and summing them greatly inflated a real household's figure.
  it("excludes rows with an empty category group or category -- transfers/split-parent rows, not real spend", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "", category: "", amount: -50000_00 },
      { date: monthsAgo(1), categoryGroup: "Bills", category: "", amount: -50000_00 },
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 },
    ]
    expect(annualSpendFromTransactions(rows, 1, 1, null).annualSpend).toBe(12000_00)
  })

  it("only counts rows whose category is in the selection, once one is given", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 },
      { date: monthsAgo(1), categoryGroup: "Long-Term Savings", category: "401k", amount: -2000_00 },
    ]
    const selection = [categoryIdFromName("Bills", "Rent")]
    expect(annualSpendFromTransactions(rows, 1, 1, selection).annualSpend).toBe(12000_00)
  })

  it("falls back to every non-empty-category row when the selection is empty (never customized)", () => {
    const rows: FileTransactionRow[] = [{ date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -1000_00 }]
    expect(annualSpendFromTransactions(rows, 1, 1, []).annualSpend).toBe(12000_00)
  })

  // Issue: "Expense Projection Type" reintroduced 2026-09-22 as a genuinely load-bearing input --
  // see ExpenseProjectionType's own doc comment in fire-accounts.ts. Same scenario/hand-calculated
  // figures as the Actual-mode test in the "Actual-backed AccountDataSource" describe block below,
  // confirming both modes' own combining logic agree on the same numbers for the same underlying
  // monthly totals. "mean" (the default/omitted 5th argument) must stay bit-for-bit the plain
  // totalSpent/historyMonths formula -- not mean-of-monthly-buckets, which would differ whenever
  // the window doesn't divide into whole calendar months (see this function's own doc comment).
  it("mean/median/hampel produce three different annualSpend figures from the same five months of history, one an outlier", () => {
    const rows: FileTransactionRow[] = [
      { date: monthsAgo(5), categoryGroup: "Bills", category: "Rent", amount: -2000_00 },
      { date: monthsAgo(4), categoryGroup: "Bills", category: "Rent", amount: -2200_00 },
      { date: monthsAgo(3), categoryGroup: "Bills", category: "Rent", amount: -1900_00 },
      { date: monthsAgo(2), categoryGroup: "Bills", category: "Rent", amount: -1800_00 },
      { date: monthsAgo(1), categoryGroup: "Bills", category: "Rent", amount: -50000_00 },
    ]
    expect(annualSpendFromTransactions(rows, 5, 1, null).annualSpend).toBe(138960_00)
    expect(annualSpendFromTransactions(rows, 5, 1, null, "mean").annualSpend).toBe(138960_00)
    const medianResult = annualSpendFromTransactions(rows, 5, 1, null, "median")
    expect(medianResult.annualSpend).toBe(24000_00)
    expect(medianResult.basis).toContain("(median)")
    const hampelResult = annualSpendFromTransactions(rows, 5, 1, null, "hampel")
    expect(hampelResult.annualSpend).toBe(23400_00)
    expect(hampelResult.basis).toContain("(Hampel filtered median)")
  })
})

describe("checkDashboard with the Actual-backed AccountDataSource (regression: #33 must be a pure refactor)", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("still produces the exact same portfolioTotal it did before the DataSource abstraction existed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = new URL(url)
        if (u.hostname !== "actual.test") return realFetch(url)
        if (/\/categorygroups$/.test(u.pathname)) return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
        if (/\/months\/[^/]+\/categories$/.test(u.pathname)) return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
        if (/\/accounts\/[^/]+\/transactions/.test(u.pathname)) return { ok: true, status: 200, json: async () => ({ data: [{ amount: 250_000_00 }] }) } as Response
        throw new Error(`Unhandled fetch in test: ${u.pathname}`)
      }),
    )
    const dataSource = actualAccountDataSource(actualConfig)
    const rawAccount = { id: "a1", name: "Brokerage", offbudget: true, closed: false }
    const accounts = classifyAccounts([rawAccount], { accounts: [] }, "1970-01-01", null)

    const result = await checkDashboard(actualConfig, dataSource, accounts, baseOptions)
    expect(result.portfolioTotal).toBe(250_000_00)
  })

  // Issue: "Expense Projection Type" (Hampel Filtered Median / Median / Mean) reintroduced
  // 2026-09-22 as a genuinely load-bearing input this time -- see ExpenseProjectionType's own doc
  // comment in fire-accounts.ts for why it was removed once already (write-only dead fields) and
  // why this time is different. Five trailing months of one category's real spend, one of them a
  // clear one-off outlier -- proves mean/median/hampel actually produce three DIFFERENT figures
  // from the exact same underlying data, not just that the option exists in the UI.
  it("mean/median/hampel produce three different annualSpend figures from the same five months of history, one an outlier", async () => {
    // Monthly spend, oldest to newest: $2,000 / $2,200 / $1,900 / $1,800 / $50,000 (a one-off).
    // Mean: (2000+2200+1900+1800+50000)/5 * 12 = $138,960/yr.
    // Median (sorted 1800,1900,2000,2200,50000): $2,000/mo * 12 = $24,000/yr.
    // Hampel: median 2000, MAD = median(|x-2000|) = median([200,100,0,200,48000]) = 200,
    // threshold = 1.4826*200*3 = 889.56, filters out only 50000, median of the rest
    // (1800,1900,2000,2200) = $1,950/mo * 12 = $23,400/yr.
    const monthlySpend = [-200000, -220000, -190000, -180000, -5000000]
    const month = (monthsAgo: number) => {
      const d = new Date()
      d.setUTCDate(1) // the 31st of a shorter month would roll into the next one
      d.setUTCMonth(d.getUTCMonth() - monthsAgo)
      return d.toISOString().slice(0, 7)
    }
    const byMonth: Record<string, number> = {}
    monthlySpend.forEach((spent, index) => {
      byMonth[month(5 - index)] = spent // index 0 -> 5 months ago ... index 4 -> 1 month ago
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = new URL(url)
        if (u.hostname !== "actual.test") return realFetch(url)
        if (/\/categorygroups$/.test(u.pathname)) {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: "g1", name: "Bills", is_income: false, categories: [{ id: "cat-1", name: "Rent", is_income: false, hidden: false, group_id: "g1" }] }] }) } as Response
        }
        const monthMatch = /\/months\/([^/]+)\/categories$/.exec(u.pathname)
        if (monthMatch) {
          const spent = byMonth[monthMatch[1] as string] ?? 0
          return { ok: true, status: 200, json: async () => ({ data: [{ id: "cat-1", name: "Rent", is_income: false, hidden: false, group_id: "g1", spent, budgeted: 0, balance: 0, carryover: false }] }) } as Response
        }
        if (/\/accounts\/[^/]+\/transactions/.test(u.pathname)) return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
        throw new Error(`Unhandled fetch in test: ${u.pathname}`)
      }),
    )
    const dataSource = actualAccountDataSource(actualConfig)
    const rawAccount = { id: "a1", name: "Brokerage", offbudget: true, closed: false }
    const accounts = classifyAccounts([rawAccount], { accounts: [] }, "1970-01-01", null)

    const meanResult = await checkDashboard(actualConfig, dataSource, accounts, { ...baseOptions, spendHistoryMonths: 5, expenseProjectionType: "mean" })
    expect(meanResult.annualSpend).toBe(138960_00)

    const medianResult = await checkDashboard(actualConfig, dataSource, accounts, { ...baseOptions, spendHistoryMonths: 5, expenseProjectionType: "median" })
    expect(medianResult.annualSpend).toBe(24000_00)

    const hampelResult = await checkDashboard(actualConfig, dataSource, accounts, { ...baseOptions, spendHistoryMonths: 5, expenseProjectionType: "hampel" })
    expect(hampelResult.annualSpend).toBe(23400_00)
  })
})
