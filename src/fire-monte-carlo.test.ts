import { describe, expect, it } from "vitest"

import { runRetirementMonteCarlo } from "./fire-monte-carlo.ts"
import type { MonteCarloAssumptions } from "./fire-dashboard.ts"
import { ACCOUNT_TYPES, ACCOUNT_TYPE_TRAITS, isPortfolioCategory } from "./fire-accounts.ts"
import type { ClassifiedAccount } from "./fire-accounts.ts"
import { simulateBridge, toBridgeAccounts } from "./fire-analysis.ts"

// Mirrors fire-dashboard.test.ts's own account()/MONTE_CARLO_ASSUMPTIONS fixtures, so a widget this
// app would export and a simulation this app runs itself are exercised the same way in tests too.
function account(overrides: Partial<ClassifiedAccount> & Pick<ClassifiedAccount, "id" | "category">): ClassifiedAccount {
  return {
    name: "Some Account",
    offbudget: true,
    type: "other",
    taxTreatment: "none",
    accessAge: null,
    allocationPreset: null,
    customReturnMean: null,
    customReturnStdDev: null,
    monthlyContribution: null,
    ruleOf55SeparationAge: null,
    earlyWithdrawalPenalty: false,
    seppMethod: null,
    seppStartAge: null,
    seppInterestRate: null,
    annualSalary: null,
    employerMatchRate: null,
    employerMatchCapRate: null,
    contributionIncreaseRate: null,
    contributionIncreaseAmount: null,
    salaryColaRate: null,
    hsaCoverage: null,
    hsaWithdrawalRestriction: null,
    hsaAnnualMedicalExpense: null,
    mortgageInterestRate: null,
    mortgageMonthlyPayment: null,
    mortgageBalanceAsOfDate: null,
    mortgageBalanceAsOf: null,
    mortgageExtraPrincipal: null,
    mortgagePaymentInExpenses: true,
    rothBasis: null,
    costBasis: null,
    costBasisRate: null,
    customWithdrawalTaxRate: null,
    withdrawalOrder: null,
    source: "heuristic",
    ...overrides,
  }
}

const MONTE_CARLO_ASSUMPTIONS: MonteCarloAssumptions = {
  withdrawalStrategy: "proportional",
  returnModel: "normal",
  withdrawalRule: { type: "none" },
  minimumWithdrawal: 0,
  inflationMean: 0.03,
  inflationStdDev: 0.02,
  taxModel: "flat",
  taxBands: [],
  simulationCount: 5000,
}

describe("runRetirementMonteCarlo", () => {
  it("uses the account's real live balance, not the vendored engine's own hardcoded pot default", () => {
    // Zero spend and zero return volatility isolates exactly one thing: does the simulated starting
    // balance match the real $12,345.67 in the balances map, or the engine's own 500,000.00 default
    // (createMonteCarloPot's own starting point, used whenever a pot's startingBalance is left
    // unset) -- the real bug this test guards: buildMonteCarloWidget never sets startingBalance
    // itself (Actual resolves that live when the widget is actually displayed), so this app's own
    // adapter has to fill it in, or every simulation silently runs on the wrong money entirely.
    const noVolatility: MonteCarloAssumptions = {
      ...MONTE_CARLO_ASSUMPTIONS,
      inflationMean: null,
    }
    const a1 = account({ id: "a1", category: "investment-taxable", allocationPreset: "equity-80", customReturnMean: 0, customReturnStdDev: 0 })
    const result = runRetirementMonteCarlo([a1], new Map([["a1", 1234567]]), 60, 60, 61, 0, noVolatility)
    expect(result.percentileBands[0]?.p50).toBe(1234567)
  })

  it("reports a comfortable plan as fully successful and an underfunded one as fully failed", () => {
    const a1 = account({ id: "a1", category: "investment-taxable", allocationPreset: "cash", customReturnMean: 0.03, customReturnStdDev: 0 })

    const comfortable = runRetirementMonteCarlo([a1], new Map([["a1", 500_000_00]]), 60, 60, 70, 1_000_00, MONTE_CARLO_ASSUMPTIONS)
    expect(comfortable.successRate).toBe(1)

    const underfunded = runRetirementMonteCarlo([a1], new Map([["a1", 1_000_00]]), 60, 60, 70, 500_000_00, MONTE_CARLO_ASSUMPTIONS)
    expect(underfunded.successRate).toBe(0)
    expect(underfunded.earliestDepletionYear).toBe(1)
  })

  it("returns one percentile band entry per year of the horizon, run from the current age (not the retirement age) through the target age", () => {
    // The simulation is one continuous timeline from today, not one that starts at retirement:
    // buildMonteCarloWidget stores the person's real currentAge/targetAge on every widget
    // regardless of which retirement age that widget represents (retirementAge only moves where
    // contributions stop and spending starts within that same timeline -- see buildSpendingPhases),
    // and Actual's own getMonteCarloHorizonYears sizes the horizon from currentAge to targetAge
    // accordingly. This app's adapter has to match that or its horizon would disagree with what
    // Actual itself would compute for the exact same widget.
    const a1 = account({ id: "a1", category: "investment-taxable", allocationPreset: "equity-80" })
    const result = runRetirementMonteCarlo([a1], new Map([["a1", 1_000_000_00]]), 60, 65, 90, 40_000_00, MONTE_CARLO_ASSUMPTIONS)
    expect(result.percentileBands).toHaveLength(31) // 90 - 60 + 1 (year 0 through year 30)
    expect(result.horizonYears).toBe(30)
  })
})

describe("contributions stop at the retirement age", () => {
  // No growth, inflation or spending, so the ending balance is exactly the starting balance plus
  // however many years were contributed: ages 60, 61 and 62 for someone retiring at 63.
  const portfolioTypes = ACCOUNT_TYPES.filter((type) => isPortfolioCategory(ACCOUNT_TYPE_TRAITS[type].category))
  const expected = 100_000_00 + 3 * 12 * 1_000_00

  it.each(portfolioTypes)("%s, in both Monte Carlo and Bridge", (type) => {
    const a1 = account({ id: "a1", type, category: ACCOUNT_TYPE_TRAITS[type].category, allocationPreset: "cash", customReturnMean: 0, customReturnStdDev: 0, monthlyContribution: 1_000_00 })
    const balances = new Map([["a1", 100_000_00]])

    const monteCarlo = runRetirementMonteCarlo([a1], balances, 60, 63, 70, 0, { ...MONTE_CARLO_ASSUMPTIONS, inflationMean: null, simulationCount: 10 })
    expect(monteCarlo.percentileBands.at(-1)?.p50).toBe(expected)

    const bridge = simulateBridge(toBridgeAccounts([a1], balances, new Map([["a1", 12 * 1_000_00]]), 63), 60, 63, 70, 0, 0)
    const end = bridge.timeline.at(-1)
    expect((end?.accessibleBalance ?? 0) + (end?.lockedBalance ?? 0)).toBe(expected)
  })

  it("adds the same salary-driven employer match in both, for the same years", () => {
    // 50% match on up to 6% of pay, with a 10% raise each year. Year one's cap ($6,000) is below the
    // employee's $6,500, the later ones aren't, so the match isn't the same amount every year.
    const a1 = account({
      id: "a1",
      type: "traditional-401k",
      category: "retirement-tax-deferred",
      allocationPreset: "cash",
      customReturnMean: 0,
      customReturnStdDev: 0,
      monthlyContribution: 6_500_00 / 12,
      annualSalary: 100_000_00,
      employerMatchRate: 0.5,
      employerMatchCapRate: 0.06,
      salaryColaRate: 0.1,
    })
    const balances = new Map([["a1", 100_000_00]])
    const withMatch = 100_000_00 + 3 * 6_500_00 + 3_000_00 + 3_250_00 + 3_250_00

    const monteCarlo = runRetirementMonteCarlo([a1], balances, 60, 63, 70, 0, { ...MONTE_CARLO_ASSUMPTIONS, inflationMean: null, simulationCount: 10 })
    expect(monteCarlo.percentileBands.at(-1)?.p50).toBeCloseTo(withMatch, 0)

    const bridge = simulateBridge(toBridgeAccounts([a1], balances, new Map([["a1", 6_500_00]]), 63), 60, 63, 70, 0, 0)
    const end = bridge.timeline.at(-1)
    expect((end?.accessibleBalance ?? 0) + (end?.lockedBalance ?? 0)).toBeCloseTo(withMatch, 0)
  })

  it.each([
    ["percentage", { contributionIncreaseRate: 0.1 }, 1_000_00 * 12 * (1 + 1.1 + 1.21)],
    ["dollar", { contributionIncreaseAmount: 50_00 }, 12 * (1_000_00 + 1_050_00 + 1_100_00)],
  ])("applies a %s increase the same way in both, whatever inflation does", (_, increase, contributed) => {
    const a1 = account({ id: "a1", type: "brokerage", category: "investment-taxable", allocationPreset: "cash", customReturnMean: 0, customReturnStdDev: 0, monthlyContribution: 1_000_00, ...increase })
    const balances = new Map([["a1", 100_000_00]])

    const monteCarlo = runRetirementMonteCarlo([a1], balances, 60, 63, 70, 0, { ...MONTE_CARLO_ASSUMPTIONS, simulationCount: 10 })
    expect(monteCarlo.percentileBands.at(-1)?.p50).toBeCloseTo(100_000_00 + contributed, 0)

    const bridge = simulateBridge(toBridgeAccounts([a1], balances, new Map([["a1", 12 * 1_000_00]]), 63), 60, 63, 70, 0, 0.03)
    const end = bridge.timeline.at(-1)
    expect((end?.accessibleBalance ?? 0) + (end?.lockedBalance ?? 0)).toBeCloseTo(100_000_00 + contributed, 0)
  })
})

describe("cost basis", () => {
  it("taxes the same share of a withdrawal in Monte Carlo and Bridge", () => {
    const a1 = account({ id: "a1", type: "brokerage", category: "investment-taxable", taxTreatment: "taxable", allocationPreset: "cash", customReturnMean: 0, customReturnStdDev: 0, costBasis: 600_000_00 })
    const balances = new Map([["a1", 1_000_000_00]])
    const run = (accounts: ClassifiedAccount[]) => {
      const monteCarlo = runRetirementMonteCarlo(accounts, balances, 60, 60, 70, 50_000_00, { ...MONTE_CARLO_ASSUMPTIONS, inflationMean: null, simulationCount: 10 })
      const bridge = simulateBridge(toBridgeAccounts(accounts, balances, new Map(), 60), 60, 60, 70, 50_000_00, 0)
      expect(monteCarlo.percentileBands.at(-1)?.p50).toBeCloseTo(bridge.timeline.at(-1)?.accessibleBalance ?? 0, -2)
      return bridge.timeline.at(-1)?.accessibleBalance ?? 0
    }
    expect(run([a1])).toBeCloseTo(1_000_000_00 - (10 * 50_000_00) / (1 - 0.15 * 0.4), -2)
    expect(run([{ ...a1, costBasis: null, costBasisRate: 0.6 }])).toBeCloseTo(run([a1]), -2)
    expect(run([{ ...a1, costBasis: null }])).toBeCloseTo(1_000_000_00 - (10 * 50_000_00) / (1 - 0.15), -2)
  })
})

describe("72(t) payments", () => {
  it("fund a plan the payments cover, and don't fund one that would need more", () => {
    const table = { tableRevisionYear: 2022, source: "test", factorByAge: [20] } // $1,000,000 pays $50,000 at 0%
    const ira = account({ id: "ira", type: "traditional-ira", category: "retirement-tax-deferred", taxTreatment: "tax-deferred", accessAge: 59, allocationPreset: "cash", customReturnMean: 0, customReturnStdDev: 0, customWithdrawalTaxRate: 0, seppMethod: "amortization", seppStartAge: 54, seppInterestRate: 0 })
    const successAt = (spend: number, accounts = [ira]) =>
      runRetirementMonteCarlo(accounts, new Map([["ira", 1_000_000_00]]), 54, 54, 65, spend, { ...MONTE_CARLO_ASSUMPTIONS, inflationMean: null, simulationCount: 10 }, [], [], table).successRate
    expect(successAt(49_000_00)).toBe(1)
    expect(successAt(70_000_00)).toBe(0)
    expect(successAt(49_000_00, [{ ...ira, seppMethod: null }])).toBe(0)
  })
})
