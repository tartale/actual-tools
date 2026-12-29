import { describe, expect, it } from "vitest"

import {
  allocateWithdrawal,
  bridgeFinding,
  calculateMortgagePayoff,
  earliestViableRetirementAge,
  magiFinding,
  monteCarloFinding,
  projectAccountBalance,
  projectedGainShare,
  seppShareOf,
  simulateBridge,
  toBridgeAccounts,
} from "./fire-analysis.ts"
import type { BridgeAccount, BridgeResult } from "./fire-analysis.ts"
import type { ClassifiedAccount } from "./fire-accounts.ts"
import type { RetirementIncomeStream } from "./fire-dashboard.ts"
import type { MonteCarloSummary } from "./fire-monte-carlo.ts"
import type { FederalTaxBrackets } from "./federal-tax-brackets.ts"
import { federalPovertyGuideline } from "./federal-poverty-guidelines.ts"
import type { FederalPovertyGuidelines } from "./federal-poverty-guidelines.ts"

// Function to build a bridge account with inert defaults -- no growth, no contributions, no tax --
// so each test only has to state the one dimension it is actually exercising.
function bridgeAccount(overrides: Partial<BridgeAccount> & Pick<BridgeAccount, "id" | "balance">): BridgeAccount {
  return {
    name: "Some Account",
    accessAge: null,
    sepp: null,
    rmd: null,
    annualContribution: 0,
    costBasis: null,
    annualSalary: null,
    employerMatchRate: null,
    employerMatchCapRate: null,
    contributionIncreaseRate: null,
    contributionIncreaseAmount: null,
    salaryColaRate: 0,
    returnMean: 0,
    withdrawalTaxRate: 0,
    earlyWithdrawalPenaltyUntilAge: null,
    withdrawalOrder: null,
    isTaxDeferred: false,
    taxTreatment: "none",
    ...overrides,
  }
}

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

describe("simulateBridge", () => {
  it("depletes the year after the reachable pool is spent down", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0)
    expect(result.depletionAge).toBe(60)
    expect(result.nextUnlockAge).toBeNull()
  })

  it("reports no depletion when the pool outlasts the plan", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 100000 })], 50, 50, 100, 100, 0)
    expect(result.depletionAge).toBeNull()
  })

  it("ignores locked money while it is still locked, and reports when it unlocks", () => {
    const accounts = [
      bridgeAccount({ id: "reachable", balance: 200 }),
      bridgeAccount({ id: "locked", balance: 1000, accessAge: 59 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 100, 100, 0)
    expect(result.accessibleAtRetirement).toBe(200)
    expect(result.lockedAtRetirement).toBe(1000)
    expect(result.depletionAge).toBe(52)
    expect(result.nextUnlockAge).toBe(59)
  })

  it("spends locked money once it has unlocked", () => {
    const accounts = [
      bridgeAccount({ id: "reachable", balance: 500 }),
      bridgeAccount({ id: "locked", balance: 500, accessAge: 53 }),
    ]
    // 500 alone would run dry entering 55; the pot unlocking at 53 carries it to 60.
    const result = simulateBridge(accounts, 50, 50, 100, 100, 0)
    expect(result.depletionAge).toBe(60)
  })

  it("still reports a gap when it outlives the first unlock tier but not the second", () => {
    const accounts = [
      bridgeAccount({ id: "reachable", balance: 300 }),
      bridgeAccount({ id: "tier1", balance: 200, accessAge: 53 }),
      bridgeAccount({ id: "tier2", balance: 5000, accessAge: 59 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 100, 100, 0)
    // Survives past the 53 tranche on its 500, then runs dry well before the 59 one opens.
    expect(result.depletionAge).toBe(55)
    expect(result.nextUnlockAge).toBe(53)
    expect(result.nextUnlockAfterDepletion).toBe(59)
    expect(result.lockedAtDepletion).toBe(5000)
    expect(bridgeFinding(result, 100).level).toBe("fail")
  })

  it("records one timeline point per year, ending at zero the year the reachable pool runs dry", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0)
    // toMatchObject, not toEqual -- this spot-checks the aggregate balance/depletion-timing shape
    // specifically; balancesByAccountId/withdrawalsByAccountId etc. have their own dedicated tests
    // below rather than needing every BridgeYear field enumerated here too.
    expect(result.timeline).toMatchObject([
      { age: 50, accessibleBalance: 1000, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 51, accessibleBalance: 900, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 52, accessibleBalance: 800, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 53, accessibleBalance: 700, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 54, accessibleBalance: 600, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 55, accessibleBalance: 500, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 56, accessibleBalance: 400, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 57, accessibleBalance: 300, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 58, accessibleBalance: 200, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      { age: 59, accessibleBalance: 100, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 },
      // The depletion year itself never reaches the allocation, so grossTaxDeferredWithdrawal stays
      // unset here -- there's no real withdrawal to report for a year that didn't actually fund.
      { age: 60, accessibleBalance: 0, lockedBalance: 0, projectedSpend: 100 },
    ])
    // The first point is exactly the retirement-age split, and the last is the depletion age --
    // the same two facts BridgeResult's own summary fields already assert, restated here as the
    // shape the chart actually draws from.
    expect(result.timeline[0]).toMatchObject({
      age: result.retirementAge,
      accessibleBalance: result.accessibleAtRetirement,
      lockedBalance: result.lockedAtRetirement,
      projectedSpend: 100,
      grossTaxDeferredWithdrawal: 0,
    })
    expect(result.timeline.at(-1)?.age).toBe(result.depletionAge)
  })

  it("records each account's own balance and that year's withdrawal from it, alongside the aggregate split", () => {
    const accounts = [
      bridgeAccount({ id: "cash", balance: 300, isTaxDeferred: false, taxTreatment: "taxable", withdrawalOrder: 0 }),
      bridgeAccount({ id: "401k", balance: 1000, isTaxDeferred: true, withdrawalOrder: 1 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 52, 100, 0)
    const byAge = new Map(result.timeline.map((year) => [year.age, year]))
    // Age 50: cash alone (300) covers the year's 100 need -- fully non-tax-deferred.
    expect(byAge.get(50)?.balancesByAccountId).toEqual({ cash: 300, "401k": 1000 })
    expect(byAge.get(50)?.withdrawalsByAccountId).toEqual({ cash: 100, "401k": 0 })
    expect(byAge.get(50)?.grossTaxDeferredWithdrawal).toBe(0)
    expect(byAge.get(50)?.grossTaxableWithdrawal).toBe(100)
    expect(byAge.get(50)?.grossTaxFreeWithdrawal).toBe(0)
    // Age 51: cash has 200 left, still covers the year alone.
    expect(byAge.get(51)?.balancesByAccountId).toEqual({ cash: 200, "401k": 1000 })
    // Age 52 (the final planToAge point): an ending-balance snapshot only -- no withdrawal was
    // ever computed for it, so withdrawalsByAccountId/grossTaxDeferredWithdrawal stay unset, same
    // as the depletion-year case above.
    expect(byAge.get(52)?.balancesByAccountId).toEqual({ cash: 100, "401k": 1000 })
    expect(byAge.get(52)?.withdrawalsByAccountId).toBeUndefined()
  })

  // annualSpend: 0 in every test below isolates the Roth-conversion mechanism (issue #29's ACA
  // subsidy floor) from the ordinary withdrawal tiering already covered above -- with nothing to
  // withdraw, grossTaxDeferredWithdrawal stays 0 and rothConversionAmountAt's own return value is
  // the only thing moving any balance.
  it("converts from a tax-deferred account to a Roth one when rothConversionAmountAt asks for it", () => {
    const accounts = [
      bridgeAccount({ id: "trad", balance: 100000, isTaxDeferred: true, taxTreatment: "tax-deferred" }),
      bridgeAccount({ id: "roth", balance: 5000, isTaxDeferred: false, taxTreatment: "tax-free" }),
    ]
    const result = simulateBridge(accounts, 50, 50, 52, 0, 0, [], undefined, () => 20000)
    expect(result.timeline[0]?.rothConversionAmount).toBe(20000)
    // Start-of-year snapshot, same timing as accessibleBalance/lockedBalance -- before the
    // conversion actually moves anything.
    expect(result.timeline[0]?.balancesByAccountId).toEqual({ trad: 100000, roth: 5000 })
    // trad: 100000 - 20000 converted; roth: 5000 + 20000 received.
    expect(result.timeline[1]?.balancesByAccountId).toEqual({ trad: 80000, roth: 25000 })
  })

  it("clamps the conversion to whatever tax-deferred balance is actually reachable", () => {
    const accounts = [
      bridgeAccount({ id: "trad", balance: 100, isTaxDeferred: true, taxTreatment: "tax-deferred" }),
      bridgeAccount({ id: "roth", balance: 0, isTaxDeferred: false, taxTreatment: "tax-free" }),
    ]
    const result = simulateBridge(accounts, 50, 50, 51, 0, 0, [], undefined, () => 1000)
    expect(result.timeline[0]?.rothConversionAmount).toBe(100)
  })

  it("does nothing when there's no Roth account anywhere in the portfolio to convert into", () => {
    const accounts = [bridgeAccount({ id: "trad", balance: 100000, isTaxDeferred: true, taxTreatment: "tax-deferred" })]
    const result = simulateBridge(accounts, 50, 50, 51, 0, 0, [], undefined, () => 20000)
    expect(result.timeline[0]?.rothConversionAmount).toBeUndefined()
  })

  it("never converts from a still-locked tax-deferred account, the same as an ordinary withdrawal wouldn't", () => {
    const accounts = [
      bridgeAccount({ id: "trad", balance: 100000, isTaxDeferred: true, taxTreatment: "tax-deferred", accessAge: 90 }),
      // A real (nonzero) reachable balance -- otherwise the reachable pool is $0 and the year
      // depletes immediately (see simulateBridge's own reachableTotal check), before ever reaching
      // the conversion logic this test means to exercise at all.
      bridgeAccount({ id: "roth", balance: 50, isTaxDeferred: false, taxTreatment: "tax-free" }),
    ]
    const result = simulateBridge(accounts, 50, 50, 51, 0, 0, [], undefined, () => 20000)
    expect(result.timeline[0]?.rothConversionAmount).toBeUndefined()
  })

  it("still converts INTO a Roth account that's itself locked for withdrawal -- receiving isn't a withdrawal", () => {
    const accounts = [
      bridgeAccount({ id: "trad", balance: 100000, isTaxDeferred: true, taxTreatment: "tax-deferred" }),
      bridgeAccount({ id: "roth", balance: 0, isTaxDeferred: false, taxTreatment: "tax-free", accessAge: 90 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 52, 0, 0, [], undefined, () => 20000)
    expect(result.timeline[0]?.rothConversionAmount).toBe(20000)
    expect(result.timeline[1]?.balancesByAccountId?.roth).toBe(20000)
  })

  it("exposes a slim per-account projection on the result, in the same order as the accounts passed in", () => {
    const accounts = [
      bridgeAccount({ id: "cash", name: "Brokerage", balance: 100, isTaxDeferred: false, taxTreatment: "taxable", accessAge: null }),
      bridgeAccount({ id: "401k", name: "401k", balance: 100, isTaxDeferred: true, taxTreatment: "tax-deferred", accessAge: 59 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 51, 10, 0)
    expect(result.accounts).toEqual([
      { id: "cash", name: "Brokerage", isTaxDeferred: false, taxTreatment: "taxable", accessAge: null, seppStartAge: null },
      { id: "401k", name: "401k", isTaxDeferred: true, taxTreatment: "tax-deferred", accessAge: 59, seppStartAge: null },
    ])
  })

  it("records through planToAge, inclusive, when the scenario never depletes", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 100000 })], 50, 50, 100, 100, 0)
    expect(result.depletionAge).toBeNull()
    expect(result.timeline).toHaveLength(51) // ages 50..100 inclusive
    expect(result.timeline[0]?.age).toBe(50)
    expect(result.timeline.at(-1)?.age).toBe(100)
  })

  it("moves an account's balance from locked to accessible in the timeline the moment it unlocks", () => {
    const accounts = [
      bridgeAccount({ id: "reachable", balance: 500 }),
      bridgeAccount({ id: "locked", balance: 500, accessAge: 53 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 100, 100, 0)
    const byAge = new Map(result.timeline.map((year) => [year.age, year]))
    // The year before it unlocks: still split, locked sitting untouched at its starting balance.
    expect(byAge.get(52)).toMatchObject({ age: 52, accessibleBalance: 300, lockedBalance: 500, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 })
    // The unlock year itself: the whole 500 has moved over, before that year's own withdrawal.
    expect(byAge.get(53)).toMatchObject({ age: 53, accessibleBalance: 700, lockedBalance: 0, projectedSpend: 100, grossTaxDeferredWithdrawal: 0 })
    // Never locked again once unlocked.
    expect(result.timeline.filter((year) => year.age >= 53).every((year) => year.lockedBalance === 0)).toBe(true)
  })

  it("nets a later-starting income stream out of spend before inflating, extending the runway", () => {
    const withoutIncome = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0)
    expect(withoutIncome.depletionAge).toBe(60)

    const pension: RetirementIncomeStream = { id: "pension", name: "Pension", startAge: 55, annualAmount: 50 }
    const withIncome = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0, [pension])
    expect(withIncome.depletionAge).toBe(65)
  })

  it("issue #59: caps a restricted HSA's own annual draw, pulling the shortfall from other accounts", () => {
    const hsa = bridgeAccount({ id: "hsa", balance: 20000, taxTreatment: "tax-free" })
    const brokerage = bridgeAccount({ id: "brokerage", balance: 100000 })
    const result = simulateBridge([hsa, brokerage], 50, 50, 100, 100, 0, [], undefined, undefined, undefined, () => new Map([["hsa", 20]]))
    const firstYear = result.timeline[0]
    expect(firstYear?.withdrawalsByAccountId).toEqual({ hsa: 20, brokerage: 80 })
  })

  it("issue #59: draws a restricted HSA first -- other accounts stay untouched while its own cap alone covers spend", () => {
    const hsa = bridgeAccount({ id: "hsa", balance: 20000, taxTreatment: "tax-free" })
    const brokerage = bridgeAccount({ id: "brokerage", balance: 100000 })
    const result = simulateBridge([hsa, brokerage], 50, 50, 100, 100, 0, [], undefined, undefined, undefined, () => new Map([["hsa", 150]]))
    const firstYear = result.timeline[0]
    expect(firstYear?.withdrawalsByAccountId).toEqual({ hsa: 100, brokerage: 0 })
  })

  it("issue #59: an unrestricted plan (no hsaWithdrawalCapAt) draws an HSA like any other tax-free pot", () => {
    const hsa = bridgeAccount({ id: "hsa", balance: 20000, taxTreatment: "tax-free" })
    const brokerage = bridgeAccount({ id: "brokerage", balance: 100000 })
    const result = simulateBridge([hsa, brokerage], 50, 50, 100, 100, 0)
    const firstYear = result.timeline[0]
    // Proportional split by balance share -- (20000/120000)*100 = 16.67, rounded by the allocation
    // math the same way an ordinary two-pot proportional split already is.
    expect(firstYear?.withdrawalsByAccountId?.hsa).toBeCloseTo(16.67, 1)
    expect(firstYear?.withdrawalsByAccountId?.brokerage).toBeCloseTo(83.33, 1)
  })

  it("issue #59: a restriction can still show as depleted with real HSA money left, unusable past its own cap", () => {
    // The unrestricted pool alone (brokerage, $170) has to cover $80/yr (the $100 need minus the
    // HSA's own $20/yr cap) -- depletes at age 52 (170 -> 90 -> 10, then short). Checking the
    // depletion threshold against the ORIGINAL $100 need instead of the $80 actually still owed
    // would call it a year earlier (age 51, since 90 < 100), which is exactly the mutation this
    // guards against -- the HSA's own much larger $20,000 balance is real, sitting right there, but
    // genuinely unusable past its own cap, so it must not be what prevents this depletion either.
    const hsa = bridgeAccount({ id: "hsa", balance: 20000, taxTreatment: "tax-free" })
    const brokerage = bridgeAccount({ id: "brokerage", balance: 170 })
    const result = simulateBridge([hsa, brokerage], 50, 50, 100, 100, 0, [], undefined, undefined, undefined, () => new Map([["hsa", 20]]))
    expect(result.depletionAge).toBe(52)
  })

  it("issue #55: nets a stream's own withdrawalTaxRate, not its raw gross annualAmount", () => {
    // A $100 gross stream at a 50% withdrawal tax rate nets exactly $50 -- the same runway as the
    // test above's own $50 gross, untaxed ($0 rate) stream, so the same depletion age (65) either way.
    const rental: RetirementIncomeStream = { id: "rental", name: "Rental income", kind: "other", startAge: 55, annualAmount: 100, withdrawalTaxRate: 0.5 }
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0, [rental])
    expect(result.depletionAge).toBe(65)
  })

  it("nets an inflating expense adjustment into spend before inflating, the same as annualSpend/income", () => {
    const result = simulateBridge(
      [bridgeAccount({ id: "a1", balance: 100000 })],
      50,
      50,
      60,
      100,
      0.1,
      [],
      undefined,
      undefined,
      (age) => (age >= 55 ? { inflating: 50, fixed: 0 } : { inflating: 0, fixed: 0 }),
    )
    const byAge = new Map(result.timeline.map((year) => [year.age, year]))
    // Before the adjustment starts: plain 10%-inflated spend, unaffected.
    expect(byAge.get(54)?.projectedSpend).toBeCloseTo(100 * 1.1 ** 4)
    // From 55 on: netted in BEFORE inflating, so it scales with the SAME factor as everything else.
    expect(byAge.get(55)?.projectedSpend).toBeCloseTo((100 + 50) * 1.1 ** 5)
    expect(byAge.get(59)?.projectedSpend).toBeCloseTo((100 + 50) * 1.1 ** 9)
  })

  it("adds a fixed expense adjustment AFTER inflating, so it stays flat rather than growing every year", () => {
    const result = simulateBridge(
      [bridgeAccount({ id: "a1", balance: 100000 })],
      50,
      50,
      60,
      100,
      0.1,
      [],
      undefined,
      undefined,
      (age) => (age >= 55 ? { inflating: 0, fixed: 50 } : { inflating: 0, fixed: 0 }),
    )
    const byAge = new Map(result.timeline.map((year) => [year.age, year]))
    expect(byAge.get(55)?.projectedSpend).toBeCloseTo(100 * 1.1 ** 5 + 50)
    // Age 59's own adjustment is the exact same flat +50 -- unlike the inflating case above, this
    // does NOT keep growing relative to the base spend.
    expect(byAge.get(59)?.projectedSpend).toBeCloseTo(100 * 1.1 ** 9 + 50)
  })

  it("floors projectedSpend at 0 rather than going negative when a fixed reduction outweighs spend", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 100000 })], 50, 50, 51, 10, 0, [], undefined, undefined, () => ({ inflating: 0, fixed: -1000 }))
    expect(result.timeline[0]?.projectedSpend).toBe(0)
  })

  it("actually draws down the portfolio faster for an expense adjustment, not just the displayed projectedSpend figure", () => {
    const withoutAdjustment = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0)
    expect(withoutAdjustment.depletionAge).toBe(60)

    // +50/yr from age 55 on shortens the runway, the same way the existing income-stream test
    // above shows a LATER-starting income stream extending it.
    const withAdjustment = simulateBridge(
      [bridgeAccount({ id: "a1", balance: 1000 })],
      50,
      50,
      100,
      100,
      0,
      [],
      undefined,
      undefined,
      (age) => (age >= 55 ? { inflating: 50, fixed: 0 } : { inflating: 0, fixed: 0 }),
    )
    expect(withAdjustment.depletionAge).toBeLessThan(60)
  })

  it("never withdraws (and so never depletes) once income alone covers spend", () => {
    const pension: RetirementIncomeStream = { id: "pension", name: "Pension", startAge: 50, annualAmount: 1000 }
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 100 })], 50, 50, 100, 100, 0, [pension])
    expect(result.depletionAge).toBeNull()
  })

  it("grosses withdrawals up for tax, shortening the runway", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 1000, withdrawalTaxRate: 0.5 })], 50, 50, 100, 100, 0)
    // Funding 100 net costs 200 gross, so 1000 lasts five years rather than ten.
    expect(result.depletionAge).toBe(55)
  })

  it("adds the early-withdrawal penalty on top of the flat rate for years before its own cutoff, then drops it", () => {
    const accounts = [bridgeAccount({ id: "a1", balance: 1_000_000, withdrawalTaxRate: 0, earlyWithdrawalPenaltyUntilAge: 52 })]
    const result = simulateBridge(accounts, 50, 50, 53, 100, 0)
    // Age 50->51: funding 100 net at a 10% penalty (no base rate) costs 100/0.9 gross.
    const balanceAfterAge50 = 1_000_000 - 100 / 0.9
    // Age 51->52: same penalty still applies (52 is the cutoff, not yet reached).
    const balanceAfterAge51 = balanceAfterAge50 - 100 / 0.9
    // Age 52->53: the cutoff age itself -- penalty no longer applies, plain 100 net = 100 gross.
    const balanceAfterAge52 = balanceAfterAge51 - 100
    expect(result.timeline.map((point) => point.accessibleBalance)).toEqual([
      expect.closeTo(1_000_000, 5),
      expect.closeTo(balanceAfterAge50, 5),
      expect.closeTo(balanceAfterAge51, 5),
      expect.closeTo(balanceAfterAge52, 5),
    ])
  })

  it("never adds the penalty for an account with no earlyWithdrawalPenaltyUntilAge set", () => {
    const result = simulateBridge([bridgeAccount({ id: "a1", balance: 1000, withdrawalTaxRate: 0 })], 50, 50, 100, 100, 0)
    expect(result.timeline[1]?.accessibleBalance).toBe(900)
  })

  it("drains pots strictly in withdrawalOrder once any account has one set, instead of proportionally", () => {
    const accounts = [
      bridgeAccount({ id: "cheap", balance: 200, withdrawalOrder: 0 }),
      bridgeAccount({ id: "expensive", balance: 10000, withdrawalTaxRate: 0.5, withdrawalOrder: 1 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 53, 100, 0)
    // Ages 50-51: the tax-free "cheap" pot alone funds the full 100/yr net need, no tax owed --
    // spent down 200 -> 100 -> 0, "expensive" untouched. Age 52 onward: "cheap" is empty, so
    // "expensive" starts paying, now owing its own 50% tax (100 net costs 200 gross).
    expect(result.timeline.map((point) => point.accessibleBalance)).toEqual([10200, 10100, 10000, 9800])
  })

  it("sorts an unset withdrawalOrder after every explicitly ordered pot, once any pot has one", () => {
    const accounts = [
      // Listed first, and far larger, but with no order set -- must still be drained LAST.
      bridgeAccount({ id: "unordered", balance: 10000 }),
      bridgeAccount({ id: "ordered", balance: 200, withdrawalOrder: 0 }),
    ]
    const result = simulateBridge(accounts, 50, 50, 53, 100, 0)
    // Same shape as the explicit-order test above -- "ordered" (200) funds ages 50-51 alone, then
    // "unordered" (10000) takes over from age 52.
    expect(result.timeline.map((point) => point.accessibleBalance)).toEqual([10200, 10100, 10000, 9900])
  })

  it("accumulates contributions until retirement, then stops", () => {
    const accounts = [bridgeAccount({ id: "a1", balance: 0, annualContribution: 500 })]
    const result = simulateBridge(accounts, 50, 52, 100, 100, 0)
    expect(result.accessibleAtRetirement).toBe(1000)
    expect(result.depletionAge).toBe(62)
  })

  it("adds a growing employer match on top of the flat employee contribution during accumulation", () => {
    // Employee's own $1,000,000/yr contribution is always the non-binding side -- the 4%-of-salary
    // cap is what actually limits the match both years, so growing salary via salaryColaRate grows
    // the match itself, exactly what this is meant to prove.
    const base = { annualContribution: 1000000, annualSalary: 1000000, employerMatchRate: 1.0, employerMatchCapRate: 0.04 }
    const flat = simulateBridge([bridgeAccount({ id: "a1", balance: 0, ...base, salaryColaRate: 0 })], 50, 52, 100, 0, 0)
    const growing = simulateBridge([bridgeAccount({ id: "a1", balance: 0, ...base, salaryColaRate: 1.0 })], 50, 52, 100, 0, 0)
    const noMatch = simulateBridge([bridgeAccount({ id: "a1", balance: 0, annualContribution: 1000000 })], 50, 52, 100, 0, 0)
    // noMatch: employee-only, 2 years x $1,000,000 = $2,000,000.
    // flat (0% COLA): + 2 years x min($1,000,000, $1,000,000*4%) = $40,000 match = $80,000 -> $2,080,000.
    // growing (100% COLA): year 1 match $40,000 (salary still $1,000,000), year 2 salary doubles to
    // $2,000,000 -> cap $80,000 -> match $80,000 -- total match $120,000 -> $2,120,000.
    expect(noMatch.accessibleAtRetirement).toBe(2000000)
    expect(flat.accessibleAtRetirement).toBe(2080000)
    expect(growing.accessibleAtRetirement).toBe(2120000)
  })

  it("inflates spending against the current age, not the retirement age", () => {
    const flat = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0)
    const inflated = simulateBridge([bridgeAccount({ id: "a1", balance: 1000 })], 50, 50, 100, 100, 0.1)
    expect(inflated.depletionAge).toBeLessThan(flat.depletionAge as number)
  })

  it("caps the tax-deferred draw at taxDeferredWithdrawalCapAt, once non-taxable alone can't cover the need", () => {
    const accounts = [
      bridgeAccount({ id: "cash", balance: 30, isTaxDeferred: false }),
      bridgeAccount({ id: "401k", balance: 1_000_000, withdrawalTaxRate: 0.5, isTaxDeferred: true }),
    ]
    const capped = simulateBridge(accounts, 50, 50, 51, 100, 0, [], () => 40)
    // Age 50: cash (30) covers 30 of the 100 net need, uncapped -- it never raises MAGI, so
    // there's no reason to hold any of it back. The remaining 70 net would ordinarily need 140
    // gross from the 50%-taxed 401k; capped at 40 gross (netting 20), the last 50 net comes from
    // the 401k again, past its own cap, as overflow (100 more gross). Combined balance drops by
    // 30 (cash) + 40 (capped tier) + 100 (overflow) = 170.
    expect(capped.timeline[1]?.accessibleBalance).toBe(1_000_030 - 170)
  })
})

describe("allocateWithdrawal", () => {
  it("draws tax-deferred up to the cap FIRST, even when non-taxable alone could have covered the whole need", () => {
    const accounts = [
      { balance: 1000, withdrawalTaxRate: 0, withdrawalOrder: null, isTaxDeferred: false },
      { balance: 1000, withdrawalTaxRate: 0.5, withdrawalOrder: null, isTaxDeferred: true },
    ]
    // Confirmed live (2026-09-21) that preferring non-taxable here, as an earlier version of this
    // tiering did, leaves real ceiling headroom sitting unused in every year non-taxable alone
    // already covers spend -- the tax-deferred balance just keeps compounding untouched instead
    // of smoothing that same lifetime income across more years while it's cheap to do so. So the
    // cap gets used FIRST: 40 gross (50% taxed) nets 20 -- the remaining 80 net need comes from
    // non-taxable, uncapped.
    const allocation = allocateWithdrawal(accounts, 100, 40)
    expect(allocation.grossByIndex).toEqual([80, 40])
  })

  it("caps tax-deferred at taxDeferredCap once non-taxable alone can't cover the need", () => {
    const accounts = [
      { balance: 30, withdrawalTaxRate: 0, withdrawalOrder: null, isTaxDeferred: false },
      { balance: 1000, withdrawalTaxRate: 0.5, withdrawalOrder: null, isTaxDeferred: true },
    ]
    const allocation = allocateWithdrawal(accounts, 100, 40)
    // 30 from non-taxable (uncapped, all it has). The remaining 70 net would need 140 gross from
    // the 50%-taxed tax-deferred pot -- capped at 40 gross (netting 20) -- the last 50 net comes
    // from tax-deferred again, past its own cap, as overflow (100 more gross): 40 + 100 = 140.
    expect(allocation.grossByIndex).toEqual([30, 140])
  })

  it("covers the whole need from tax-deferred alone, without touching non-taxable, when it stays under the cap", () => {
    const accounts = [
      { balance: 10, withdrawalTaxRate: 0, withdrawalOrder: null, isTaxDeferred: false },
      { balance: 1000, withdrawalTaxRate: 0.5, withdrawalOrder: null, isTaxDeferred: true },
    ]
    // The whole 100 net need would need 200 gross from the 50%-taxed tax-deferred pot -- well
    // under a 1000 cap, so tier 1 covers it entirely and the $10 non-taxable pot is never touched.
    const allocation = allocateWithdrawal(accounts, 100, 1000)
    expect(allocation.grossByIndex).toEqual([0, 200])
  })

  it("allocates proportionally across accounts when no order or cap is given (today's default)", () => {
    const accounts = [
      { balance: 300, withdrawalTaxRate: 0, withdrawalOrder: null, isTaxDeferred: false },
      { balance: 700, withdrawalTaxRate: 0, withdrawalOrder: null, isTaxDeferred: true },
    ]
    const allocation = allocateWithdrawal(accounts, 100)
    expect(allocation.grossByIndex).toEqual([30, 70])
  })
})

// Function to build a bridge result with inert defaults -- bridgeFinding reads only the summary
// fields, never the timeline, so these tests never need to fabricate one.
function bridgeResult(overrides: Partial<BridgeResult> & Pick<BridgeResult, "retirementAge">): BridgeResult {
  return {
    accessibleAtRetirement: 0,
    lockedAtRetirement: 0,
    depletionAge: null,
    nextUnlockAge: null,
    lockedAtDepletion: 0,
    nextUnlockAfterDepletion: null,
    timeline: [],
    history: [],
    accumulation: [],
    accounts: [],
    ...overrides,
  }
}

describe("bridgeFinding", () => {
  it("passes a scenario that funds every year", () => {
    const finding = bridgeFinding(bridgeResult({ retirementAge: 59, accessibleAtRetirement: 100 }), 100)
    expect(finding.level).toBe("ok")
  })

  it("fails a scenario that runs dry before its locked money unlocks", () => {
    const finding = bridgeFinding(
      bridgeResult({ retirementAge: 52, accessibleAtRetirement: 200, lockedAtRetirement: 1000, depletionAge: 54, nextUnlockAge: 59, lockedAtDepletion: 1000, nextUnlockAfterDepletion: 59 }),
      100,
    )
    expect(finding.level).toBe("fail")
    expect(finding.title).toContain("5 yrs before the next")
    expect(finding.title).toContain("unlocks at age 59")
  })

  it("warns, rather than failing, when everything has already unlocked", () => {
    const finding = bridgeFinding(bridgeResult({ retirementAge: 59, accessibleAtRetirement: 1000, depletionAge: 80 }), 100)
    expect(finding.level).toBe("warn")
  })
})

describe("cost basis", () => {
  const taxable = { id: "a1", balance: 1000_00, withdrawalTaxRate: 0.15 }

  it("taxes only the gain in a withdrawal, and uses the basis up in proportion", () => {
    // 40% gain at 15% is 6%, so $94 spent takes $100 out. Basis and balance fall together, so the
    // second year is the same.
    const { timeline } = simulateBridge([bridgeAccount({ ...taxable, costBasis: 600_00 })], 60, 60, 62, 94_00, 0)
    expect(timeline.slice(0, 2).map((year) => [year.withdrawalsByAccountId?.a1, year.realizedGains].map((cents) => Math.round(cents ?? -1)))).toEqual([[100_00, 40_00], [100_00, 40_00]])
    expect(timeline[1]?.accessibleBalance).toBeCloseTo(900_00)
  })

  it("taxes the whole withdrawal, and reports no gain, when none is set", () => {
    const { timeline } = simulateBridge([bridgeAccount(taxable)], 60, 60, 61, 85_00, 0)
    expect(timeline[0]?.withdrawalsByAccountId?.a1).toBeCloseTo(100_00)
    expect(timeline[0]?.realizedGains).toBe(0)
  })

  it("taxes nothing while the balance is below its basis", () => {
    const { timeline } = simulateBridge([bridgeAccount({ ...taxable, costBasis: 1500_00 })], 60, 60, 61, 100_00, 0)
    expect(timeline[0]?.withdrawalsByAccountId?.a1).toBeCloseTo(100_00)
  })

  it("adds contributions to the basis but not growth", () => {
    expect(projectedGainShare(bridgeAccount({ ...taxable, costBasis: 500_00, annualContribution: 500_00 }), 60, 61)).toBeCloseTo(1 - 1000 / 1500)
    expect(projectedGainShare(bridgeAccount({ ...taxable, costBasis: 1000_00, returnMean: 1 }), 60, 61)).toBeCloseTo(0.5)
    // Same answer from the full simulation: doubled in the year before retirement, so half is gain.
    const { timeline } = simulateBridge([bridgeAccount({ ...taxable, costBasis: 1000_00, returnMean: 1 })], 60, 61, 62, 100_00, 0)
    expect((timeline[0]?.realizedGains ?? 0) / (timeline[0]?.withdrawalsByAccountId?.a1 ?? 1)).toBeCloseTo(0.5)
  })

  it("leaves room for the gains themselves under an income ceiling", () => {
    // $100 of income allowed, $150 needed. Half of anything sold is gain, so $50 tax-deferred plus
    // $100 sold ($50 gain) lands exactly on it.
    const accounts = [bridgeAccount({ id: "ira", balance: 10000_00, isTaxDeferred: true }), bridgeAccount({ id: "a1", balance: 10000_00, costBasis: 5000_00 })]
    const { timeline } = simulateBridge(accounts, 60, 60, 61, 150_00, 0, [], (_, gains) => Math.max(0, 100_00 - gains))
    expect(timeline[0]?.withdrawalsByAccountId?.ira).toBeCloseTo(50_00, -1)
    expect(timeline[0]?.realizedGains).toBeCloseTo(50_00, -1)
  })
})

describe("required minimum distributions", () => {
  // A tenth of the balance from 75, so the arithmetic stays readable.
  const rmd = { startAge: 75, amount: (balance: number) => Math.round(balance / 10) }
  const traditional = (overrides: Partial<BridgeAccount> = {}) =>
    bridgeAccount({ id: "401k", balance: 100000, isTaxDeferred: true, taxTreatment: "tax-deferred", withdrawalTaxRate: 0.2, withdrawalOrder: 1, rmd, ...overrides })
  const at = (result: ReturnType<typeof simulateBridge>, age: number) => result.timeline.find((point) => point.age === age)

  it("come out from their start age even when nothing is needed, and are reinvested after tax", () => {
    const accounts = [traditional(), bridgeAccount({ id: "brokerage", balance: 0, taxTreatment: "taxable", costBasis: 0 })]
    const result = simulateBridge(accounts, 74, 74, 77, 0, 0)
    expect(at(result, 74)?.grossTaxDeferredWithdrawal).toBe(0)
    expect(at(result, 74)?.requiredDistributions).toBeUndefined()
    expect(at(result, 75)).toMatchObject({ grossTaxDeferredWithdrawal: 10000, requiredDistributions: 10000, withdrawalsByAccountId: { "401k": 10000 } })
    expect(at(result, 76)?.balancesByAccountId).toEqual({ "401k": 90000, brokerage: 8000 })
    expect(at(result, 77)?.balancesByAccountId).toEqual({ "401k": 81000, brokerage: 15200 })
  })

  it("pay for the year first, ahead of an account that would otherwise be drawn before them", () => {
    const accounts = [bridgeAccount({ id: "roth", balance: 50000, taxTreatment: "tax-free", withdrawalOrder: 0 }), traditional()]
    // $100 required is $80 after tax; the Roth covers the other $10 of the $90 needed.
    const result = simulateBridge(accounts, 75, 75, 76, 9000, 0)
    expect(at(result, 75)?.withdrawalsByAccountId).toMatchObject({ "401k": 10000, roth: 1000 })
    expect(at(result, 75)).toMatchObject({ grossTaxDeferredWithdrawal: 10000, grossTaxableWithdrawal: 0, grossTaxFreeWithdrawal: 1000 })
  })

  it("count toward what the account gives when more than the required amount is needed", () => {
    const result = simulateBridge([traditional()], 75, 75, 76, 16000, 0)
    expect(at(result, 75)).toMatchObject({ grossTaxDeferredWithdrawal: 20000, requiredDistributions: 10000, withdrawalsByAccountId: { "401k": 20000 } })
  })

  it("use up the room under a MAGI ceiling", () => {
    const accounts = [traditional(), bridgeAccount({ id: "roth", balance: 50000, taxTreatment: "tax-free", withdrawalOrder: 0 })]
    const result = simulateBridge(accounts, 75, 75, 76, 16000, 0, [], () => 12000)
    expect(at(result, 75)?.withdrawalsByAccountId).toMatchObject({ "401k": 12000, roth: 6400 })
  })

  it("go to a taxable account of their own when the plan has none, listed only once it's used", () => {
    const result = simulateBridge([traditional({ returnMean: 0.1 })], 75, 75, 77, 0, 0)
    expect(result.accounts.map((account) => account.name)).toEqual(["Some Account", "Reinvested distributions"])
    // Grows like the account it came from.
    expect(at(result, 76)?.balancesByAccountId?.["reinvested-distributions"]).toBeCloseTo(8800, 6)
    expect(simulateBridge([traditional()], 75, 75, 77, 8000, 0).accounts).toHaveLength(1)
  })
})

describe("72(t) payments", () => {
  // factorByAge[0] stands in for every age: a flat 20 years, so $1,000,000 at 0% pays $50,000.
  const table = { tableRevisionYear: 2022, source: "test", factorByAge: [20] }
  const ira = (overrides: Partial<ClassifiedAccount> = {}) =>
    account({ id: "ira", category: "retirement-tax-deferred", type: "traditional-ira", taxTreatment: "tax-deferred", accessAge: 59, customReturnMean: 0, customWithdrawalTaxRate: 0, seppMethod: "amortization", seppStartAge: 54, seppInterestRate: 0, ...overrides })
  const cash = account({ id: "cash", category: "investment-taxable", type: "savings", taxTreatment: "taxable", customReturnMean: 0, customWithdrawalTaxRate: 0 })
  const run = (accounts: ClassifiedAccount[], spend: number, retirementAge = 54, balances = new Map([["ira", 1_000_000_00], ["cash", 1_000_000_00]])) =>
    simulateBridge(toBridgeAccounts(accounts, balances, new Map(), retirementAge, table), retirementAge, retirementAge, 65, spend, 0)
  const drawn = (result: ReturnType<typeof run>, id: string) => result.timeline.slice(0, 7).map((year) => Math.round((year.withdrawalsByAccountId?.[id] ?? 0) / 100))

  it("pay the scheduled amount and no more, until the later of five years or the normal access age", () => {
    const result = run([ira(), cash], 80_000_00)
    expect(result.accounts.map((each) => [each.id, each.seppStartAge])).toEqual([["ira", 54], ["cash", null]])
    // 54 through 58 on schedule with cash covering the rest, then the account is open at 59.
    expect(drawn(result, "ira").slice(0, 5)).toEqual([50000, 50000, 50000, 50000, 50000])
    expect(drawn(result, "cash").slice(0, 5)).toEqual([30000, 30000, 30000, 30000, 30000])
    expect(result.timeline[0]?.lockedBalance).toBe(1_000_000_00)
    expect(result.timeline[5]?.lockedBalance).toBe(0)
    expect(result.timeline[0]?.grossTaxDeferredWithdrawal).toBe(50_000_00)
    // Started at 57, five years runs past 59.
    expect(run([ira({ seppStartAge: 57 }), cash], 80_000_00, 57).timeline.map((year) => year.lockedBalance === 0)).toEqual([false, false, false, false, false, true, true, true, true])
  })

  it("can't be stretched to cover a shortfall", () => {
    expect(run([ira()], 80_000_00).depletionAge).toBe(54)
    expect(run([ira()], 50_000_00).depletionAge).toBeNull()
  })

  it("come out even when they aren't needed, and what's left over is spent next year", () => {
    const result = run([ira(), cash], 20_000_00)
    expect(drawn(result, "ira").slice(0, 5)).toEqual([50000, 50000, 50000, 50000, 50000])
    expect(drawn(result, "cash").slice(0, 5)).toEqual([0, 0, 0, 0, 0])
    // $30,000 a year kept for five years, and nothing lost along the way.
    const end = result.timeline.at(-1)
    expect((end?.accessibleBalance ?? 0) + (end?.lockedBalance ?? 0)).toBeCloseTo(2_000_000_00 - 11 * 20_000_00)
  })

  it("are worked out again each year under the RMD method", () => {
    expect(drawn(run([ira({ seppMethod: "rmd" }), cash], 80_000_00), "ira").slice(0, 3)).toEqual([50000, 47500, 45125])
  })

  it("don't start before retirement, or at all once the account is open anyway", () => {
    expect(drawn(run([ira(), cash], 80_000_00, 56), "ira")[0]).toBe(50000)
    expect(toBridgeAccounts([ira()], new Map(), new Map(), 60, table)[0]).toMatchObject({ sepp: null, accessAge: 59 })
    expect(toBridgeAccounts([ira({ ruleOf55SeparationAge: 55, seppStartAge: 56 })], new Map(), new Map(), 55, table)[0]).toMatchObject({ sepp: null, accessAge: 55 })
    expect(toBridgeAccounts([ira()], new Map(), new Map(), 54, null)[0]).toMatchObject({ sepp: null, accessAge: 59 })
  })

  it("count toward an income ceiling before any optional withdrawal", () => {
    const other = account({ id: "other", category: "retirement-tax-deferred", type: "inherited-ira", taxTreatment: "tax-deferred", customReturnMean: 0, customWithdrawalTaxRate: 0 })
    const accounts = toBridgeAccounts([ira(), other, cash], new Map([["ira", 1_000_000_00], ["other", 1_000_000_00], ["cash", 1_000_000_00]]), new Map(), 54, table)
    const [first] = simulateBridge(accounts, 54, 54, 56, 100_000_00, 0, [], () => 70_000_00).timeline
    expect(first?.withdrawalsByAccountId).toMatchObject({ ira: 50_000_00, other: 20_000_00, cash: 30_000_00 })
  })

  it("add up to the share of the account Monte Carlo opens for them", () => {
    const [bridge] = toBridgeAccounts([ira()], new Map([["ira", 1_000_000_00]]), new Map(), 54, table)
    expect(seppShareOf(bridge as BridgeAccount)).toBeCloseTo(0.25) // five payments of 1/20
  })
})

describe("holding gains under an income ceiling", () => {
  const brokerage = bridgeAccount({ id: "stock", balance: 1000_00, costBasis: 500_00, withdrawalOrder: 1 })
  const roth = (balance: number) => bridgeAccount({ id: "roth", balance, withdrawalOrder: 2 })
  const firstYear = (accounts: BridgeAccount[]) => simulateBridge(accounts, 60, 60, 61, 300_00, 0, [], (_, gains) => Math.max(0, 100_00 - gains), undefined, undefined, undefined, () => 100_00).timeline[0]

  it("switches to money with no gain once the ceiling is reached, whatever the order says", () => {
    const year = firstYear([brokerage, roth(1000_00)])
    expect(year?.withdrawalsByAccountId?.stock).toBeCloseTo(200_00)
    expect(year?.withdrawalsByAccountId?.roth).toBeCloseTo(100_00)
    expect(year?.realizedGains).toBeCloseTo(100_00)
  })

  it("goes past it only when there's nothing else left", () => {
    const year = firstYear([brokerage, roth(40_00)])
    expect(year?.withdrawalsByAccountId?.roth).toBeCloseTo(40_00)
    expect(year?.withdrawalsByAccountId?.stock).toBeCloseTo(260_00)
  })
})

describe("earliestViableRetirementAge", () => {
  it("returns currentAge itself when the plan is already viable immediately", () => {
    const accounts = [account({ id: "a1", category: "investment-taxable" })]
    const balances = new Map([["a1", 1_000_000]])
    const result = earliestViableRetirementAge(accounts, balances, new Map(), 60, 62, 10, 0)
    expect(result).toBe(60)
  })

  it("scans forward to the first age that becomes viable once enough has accumulated", () => {
    // $0 balance, $1,000/yr flat contribution (accumulation only, see annualContribution's own
    // "flat, never grows" convention), $900/yr spend, no growth/inflation/tax (allocationPreset
    // unset -> 0% return; default taxTreatment "none" -> 0% withdrawal tax) -- clean enough to
    // verify every candidate age by hand:
    // - age 60: $0 entering withdrawal -> depletes immediately. Not viable.
    // - age 61: one accumulation year (age 60) -> $1,000 entering withdrawal. Covers age 61's own
    //   $900 (-> $100 left), but comes up short on age 62's -> depletes. Not viable.
    // - age 62: two accumulation years -> $2,000 entering withdrawal. $2,000 -> $1,100 (age 62) ->
    //   $200 (age 63). Never runs dry before planToAge. Viable.
    const accounts = [account({ id: "a1", category: "investment-taxable" })]
    const balances = new Map([["a1", 0]])
    const contributions = new Map([["a1", 1000]])
    const result = earliestViableRetirementAge(accounts, balances, contributions, 60, 64, 900, 0)
    expect(result).toBe(62)
  })

  it("returns null when currentAge already exceeds planToAge -- no age in range to even scan", () => {
    const accounts = [account({ id: "a1", category: "investment-taxable" })]
    const balances = new Map([["a1", 1_000_000]])
    const result = earliestViableRetirementAge(accounts, balances, new Map(), 65, 60, 10, 0)
    expect(result).toBeNull()
  })
})

// Same fixture/figures as estimateMagi's own "combines every ordinary-income source" test in
// federal-tax-brackets.test.ts, reused here rather than re-derived -- magiFinding is purely a
// formatting layer over that same function.
const MAGI_TABLE: FederalTaxBrackets = {
  taxYear: 2026,
  source: "https://example.com",
  standardDeduction: { single: 1610000, marriedFilingJointly: 3220000, headOfHousehold: 2415000 },
  brackets: {
    single: [
      { rate: 0.1, upTo: 1240000 },
      { rate: 0.12, upTo: 5040000 },
      { rate: 0.22, upTo: 10570000 },
      { rate: 0.24, upTo: 20177500 },
      { rate: 0.32, upTo: 25622500 },
      { rate: 0.35, upTo: 64060000 },
      { rate: 0.37, upTo: null },
    ],
    marriedFilingJointly: [{ rate: 0.1, upTo: null }],
    headOfHousehold: [{ rate: 0.1, upTo: null }],
  },
}

const POVERTY_TABLE: FederalPovertyGuidelines = {
  guidelineYear: 2025,
  source: "https://example.com",
  base: 1565000, // $15,650
  perAdditionalPerson: 550000, // $5,500
  subsidyCliffAt400Pct: true,
}

describe("magiFinding", () => {
  it("states MAGI, marginal/effective rate, and the withdrawal/pension/SS breakdown", () => {
    const finding = magiFinding(59, 0, 20000_00, 60000_00, 0, "single", MAGI_TABLE, null)
    expect(finding.level).toBe("info")
    // MAGI $80,000, marginal 22% (see estimateMagi's own equivalent test) -- 811000/7700000 = 10.5%.
    expect(finding.title).toBe("age 59 -- est. MAGI $80,000.00 puts you in the 22% federal bracket (10.5% effective).")
    expect(finding.detail[0]).toBe("$60,000.00 tax-deferred, $0.00 pension, $17,000.00 taxable Social Security -- taxable income $60,900.00 after the standard deduction.")
    expect(finding.detail[1]).toBe("MAGI also counts the $3,000.00 of Social Security that isn't taxed, as the ACA does.")
    expect(finding.detail[2]).toContain("not a line from Form 1040")
    expect(finding.detail).toHaveLength(3)
  })

  it("adds %FPL to the title when aca context is given", () => {
    // MAGI $80,000 / $21,150 (household of 2: $15,650 + $5,500) = 378.25% -> 378.3%.
    const finding = magiFinding(59, 0, 20000_00, 60000_00, 0, "single", MAGI_TABLE, { targetGuideline: federalPovertyGuideline(2, POVERTY_TABLE) })
    expect(finding.title).toBe("age 59 -- est. MAGI $80,000.00 (378.3% FPL) puts you in the 22% federal bracket (10.5% effective).")
    // The detail lines are unaffected by aca -- the cliff itself is a chart marker, not text here.
    expect(finding.detail).toHaveLength(3)
  })

  it("adds a detail line when a Roth conversion contributed to MAGI", () => {
    const finding = magiFinding(59, 0, 0, 40000_00, 20000_00, "single", MAGI_TABLE, null)
    expect(finding.detail).toContain("Includes a $20,000.00 Roth conversion to keep MAGI at the ACA subsidy floor.")
    expect(finding.detail).toHaveLength(3)
  })
})

function monteCarloSummary(overrides: Partial<MonteCarloSummary> = {}): MonteCarloSummary {
  return {
    successRate: 1,
    percentileBands: [],
    depletionHistogram: [],
    depletionProbabilityByYear: [],
    medianEndingBalance: 0,
    medianTotalWithdrawn: 0,
    medianDepletionYear: null,
    earliestDepletionYear: null,
    latestDepletionYear: null,
    worstRunPath: [],
    simulationCount: 5000,
    horizonYears: 30,
    ...overrides,
  }
}

describe("monteCarloFinding", () => {
  it("passes a scenario where every simulated run funds the plan", () => {
    const finding = monteCarloFinding(monteCarloSummary({ successRate: 1 }), 60, 65, 90)
    expect(finding.level).toBe("ok")
    expect(finding.title).toContain("every simulated run funds the plan through age 90")
  })

  it("still passes, but with the percentage stated, comfortably above the 90% line", () => {
    const finding = monteCarloFinding(monteCarloSummary({ successRate: 0.95 }), 60, 65, 90)
    expect(finding.level).toBe("ok")
    expect(finding.title).toContain("95%")
  })

  it("warns between 50% and 90% success", () => {
    const finding = monteCarloFinding(monteCarloSummary({ successRate: 0.7 }), 60, 65, 90)
    expect(finding.level).toBe("warn")
    expect(finding.title).toContain("70%")
  })

  it("fails below 50% success, and states the median depletion age", () => {
    const finding = monteCarloFinding(monteCarloSummary({ successRate: 0.3, medianDepletionYear: 12 }), 60, 65, 90)
    expect(finding.level).toBe("fail")
    expect(finding.detail.join(" ")).toContain("around age 72")
  })

  it("always states the median ending balance", () => {
    const finding = monteCarloFinding(monteCarloSummary({ successRate: 1, medianEndingBalance: 123456 }), 60, 65, 90)
    expect(finding.detail.join(" ")).toContain("$1,234.56")
  })
})

describe("toBridgeAccounts", () => {
  it("keeps portfolio accounts only and applies Rule of 55 to the access age", () => {
    const accounts = [
      account({ id: "a1", category: "retirement-tax-deferred", accessAge: 59, ruleOf55SeparationAge: 55, taxTreatment: "tax-deferred", allocationPreset: "equity-80" }),
      account({ id: "a2", category: "debt" }),
    ]
    const built = toBridgeAccounts(accounts, new Map([["a1", 500]]), new Map([["a1", 1200]]), 60)
    expect(built).toHaveLength(1)
    expect(built[0]).toMatchObject({ id: "a1", balance: 500, accessAge: 55, annualContribution: 1200, withdrawalTaxRate: 0.22 })
  })

  it("threads salary/employer-match fields through, defaulting salaryColaRate to 0", () => {
    const accounts = [account({ id: "a1", category: "retirement-tax-deferred", annualSalary: 15000000, employerMatchRate: 1.0, employerMatchCapRate: 0.04 })]
    const built = toBridgeAccounts(accounts, new Map(), new Map(), 65)
    expect(built[0]).toMatchObject({ annualSalary: 15000000, employerMatchRate: 1.0, employerMatchCapRate: 0.04, salaryColaRate: 0 })
  })

  it("carries a configured salaryColaRate through unchanged", () => {
    const accounts = [account({ id: "a1", category: "retirement-tax-deferred", annualSalary: 15000000, salaryColaRate: 0.03 })]
    const built = toBridgeAccounts(accounts, new Map(), new Map(), 65)
    expect(built[0]).toMatchObject({ salaryColaRate: 0.03 })
  })

  it("treats a missing balance or contribution as zero and a missing preset as no growth", () => {
    const accounts = [account({ id: "a1", category: "investment-taxable" })]
    const built = toBridgeAccounts(accounts, new Map(), new Map(), 65)
    expect(built[0]).toMatchObject({ balance: 0, annualContribution: 0, returnMean: 0 })
  })

  it("uses the account's own customReturnMean, overriding its preset's own default", () => {
    const accounts = [account({ id: "a1", category: "investment-taxable", allocationPreset: "equity-100", customReturnMean: 0.055 })]
    const built = toBridgeAccounts(accounts, new Map(), new Map(), 65)
    expect(built[0]).toMatchObject({ returnMean: 0.055 })
  })

  it("uses the account's own customWithdrawalTaxRate over the type-wide default", () => {
    const accounts = [account({ id: "a1", category: "retirement-tax-deferred", taxTreatment: "tax-deferred", customWithdrawalTaxRate: 0.3 })]
    const built = toBridgeAccounts(accounts, new Map(), new Map(), 65)
    expect(built[0]).toMatchObject({ withdrawalTaxRate: 0.3 })
  })

  it("splits a roth-ira with a basis into an always-accessible and a locked entry", () => {
    const accounts = [
      account({ id: "a1", name: "Roth", category: "retirement-roth", type: "roth-ira", accessAge: 59, allocationPreset: "equity-80", rothBasis: 300 }),
    ]
    const built = toBridgeAccounts(accounts, new Map([["a1", 1000]]), new Map([["a1", 120]]), 65)
    expect(built).toHaveLength(2)
    const basis = built.find((b) => b.id === "a1-basis")
    const growth = built.find((b) => b.id === "a1-growth")
    expect(basis).toMatchObject({ name: "Roth (basis)", balance: 300, accessAge: null, annualContribution: 120 })
    expect(growth).toMatchObject({ name: "Roth (growth)", balance: 700, accessAge: 59, annualContribution: 0 })
  })

  it("clamps a roth-ira's basis portion to the live balance when the market has dropped below it", () => {
    const accounts = [account({ id: "a1", category: "retirement-roth", type: "roth-ira", accessAge: 59, allocationPreset: "equity-80", rothBasis: 1000 })]
    const built = toBridgeAccounts(accounts, new Map([["a1", 400]]), new Map(), 65)
    expect(built.find((b) => b.id === "a1-basis")).toMatchObject({ balance: 400 })
    expect(built.find((b) => b.id === "a1-growth")).toMatchObject({ balance: 0 })
  })

  it("keeps the growth portion's normal access age (roth-ira is never Rule of 55 eligible)", () => {
    const accounts = [account({ id: "a1", category: "retirement-roth", type: "roth-ira", accessAge: 59, allocationPreset: "equity-80", rothBasis: 100 })]
    const built = toBridgeAccounts(accounts, new Map([["a1", 500]]), new Map(), 65)
    expect(built.find((b) => b.id === "a1-growth")).toMatchObject({ accessAge: 59 })
  })

  it("grants full access and carries the normal accessAge as the penalty cutoff when the penalty option is accepted", () => {
    const accounts = [account({ id: "a1", category: "retirement-tax-deferred", type: "traditional-401k", accessAge: 59, taxTreatment: "tax-deferred", allocationPreset: "equity-80", earlyWithdrawalPenalty: true })]
    const built = toBridgeAccounts(accounts, new Map([["a1", 500]]), new Map(), 65)
    expect(built[0]).toMatchObject({ accessAge: null, earlyWithdrawalPenaltyUntilAge: 59 })
  })

  it("leaves earlyWithdrawalPenaltyUntilAge null for an account with no accessAge to shorten", () => {
    const accounts = [account({ id: "a1", category: "investment-taxable", type: "brokerage", accessAge: null, taxTreatment: "taxable", allocationPreset: "equity-80", earlyWithdrawalPenalty: true })]
    const built = toBridgeAccounts(accounts, new Map([["a1", 500]]), new Map(), 65)
    expect(built[0]).toMatchObject({ accessAge: null, earlyWithdrawalPenaltyUntilAge: null })
  })

  it("applies the penalty cutoff to a roth-ira's growth entry only, never its already-free basis entry", () => {
    const accounts = [
      account({ id: "a1", name: "Roth", category: "retirement-roth", type: "roth-ira", accessAge: 59, allocationPreset: "equity-80", rothBasis: 300, earlyWithdrawalPenalty: true }),
    ]
    const built = toBridgeAccounts(accounts, new Map([["a1", 1000]]), new Map(), 65)
    expect(built.find((b) => b.id === "a1-basis")).toMatchObject({ accessAge: null, earlyWithdrawalPenaltyUntilAge: null })
    expect(built.find((b) => b.id === "a1-growth")).toMatchObject({ accessAge: null, earlyWithdrawalPenaltyUntilAge: 59 })
  })

  it("does not split a roth-ira with no basis entered, or any other account type", () => {
    const noBasis = toBridgeAccounts([account({ id: "a1", category: "retirement-roth", type: "roth-ira", allocationPreset: "equity-80" })], new Map(), new Map(), 65)
    expect(noBasis).toHaveLength(1)
    expect(noBasis[0]?.id).toBe("a1")

    const traditional = toBridgeAccounts(
      [account({ id: "a1", category: "retirement-tax-deferred", type: "traditional-ira", allocationPreset: "equity-80", rothBasis: 300 })],
      new Map(),
      new Map(),
      65,
    )
    expect(traditional).toHaveLength(1)
  })
})

describe("projectAccountBalance", () => {
  it("grows balance by contribution then mean return every year, same as before employer match existed", () => {
    const acct = bridgeAccount({ id: "a1", balance: 100000, annualContribution: 10000, returnMean: 0.1 })
    // Year 1: (100000 + 10000) * 1.1 = 121000. Year 2: (121000 + 10000) * 1.1 = 144100.
    expect(projectAccountBalance([acct], 60, 62)).toBeCloseTo(144100)
  })

  it("adds a flat employer match every year when salaryColaRate is 0", () => {
    const acct = bridgeAccount({
      id: "a1", balance: 0, annualContribution: 100000, returnMean: 0,
      annualSalary: 10000000, employerMatchRate: 1.0, employerMatchCapRate: 0.04, salaryColaRate: 0,
    })
    // Employer match each year: min(100000, 10000000*0.04) = 100000, matched 100% = 100000.
    // Two years, no growth: 0 + (100000 + 100000) + (100000 + 100000) = 400000.
    expect(projectAccountBalance([acct], 60, 62)).toBe(400000)
  })

  it("grows the employer match with salary via salaryColaRate, while the employee's own contribution stays flat", () => {
    const acct = bridgeAccount({
      id: "a1", balance: 0, annualContribution: 100000, returnMean: 0,
      annualSalary: 10000000, employerMatchRate: 1.0, employerMatchCapRate: 0.04, salaryColaRate: 0.1,
    })
    // Year 1 (age 60, 0 years elapsed): salary 10,000,000 -> cap 400,000 -> match min(100000, 400000) = 100000.
    // Year 2 (age 61, 1 year elapsed): salary 11,000,000 -> cap 440,000 -> match still capped by employee's own 100000.
    // Employer match doesn't actually change here since employee's own contribution (100000) is always
    // the binding constraint well under either year's cap -- so this and the 0%-COLA case above agree.
    expect(projectAccountBalance([acct], 60, 62)).toBe(400000)
  })

  it("lets a growing employer-match cap overtake a larger flat employee contribution once salary catches up", () => {
    const acct = bridgeAccount({
      id: "a1", balance: 0, annualContribution: 500000, returnMean: 0,
      annualSalary: 10000000, employerMatchRate: 1.0, employerMatchCapRate: 0.04, salaryColaRate: 0.5,
    })
    // Year 1 (0 years elapsed): salary 10,000,000 -> cap 400,000 -> match min(500000, 400000) = 400000.
    // Year 2 (1 year elapsed): salary 15,000,000 -> cap 600,000 -> match min(500000, 600000) = 500000.
    // Total added to balance: (500000 + 400000) + (500000 + 500000) = 1900000.
    expect(projectAccountBalance([acct], 60, 62)).toBe(1900000)
  })

  it("adds nothing for an account with no employer match configured", () => {
    const acct = bridgeAccount({ id: "a1", balance: 0, annualContribution: 100000, returnMean: 0 })
    expect(projectAccountBalance([acct], 60, 62)).toBe(200000)
  })
})

describe("calculateMortgagePayoff", () => {
  it("computes months remaining and a payoff date for a standard amortizing loan", () => {
    const result = calculateMortgagePayoff({ interestRate: 0.06, monthlyPayment: 200000, balanceAsOfDate: "2026-01-01", balanceAsOf: 30000000 }, new Date("2026-01-01"))
    expect(result).toEqual({ monthsRemaining: 278, payoffDate: "2049-03-01" })
  })

  it("errors instead of returning a payoff date when the payment doesn't cover the interest", () => {
    // $300,000 at 6% accrues $1,500/mo in interest -- a $1,000/mo payment can never catch up.
    const result = calculateMortgagePayoff({ interestRate: 0.06, monthlyPayment: 100000, balanceAsOfDate: "2026-01-01", balanceAsOf: 30000000 }, new Date("2026-01-01"))
    expect("error" in result && result.error).toContain("doesn't cover the interest")
  })

  it("handles a zero-interest loan as simple division", () => {
    const result = calculateMortgagePayoff({ interestRate: 0, monthlyPayment: 50000, balanceAsOfDate: "2026-01-01", balanceAsOf: 500000 }, new Date("2026-01-01"))
    expect(result).toEqual({ monthsRemaining: 10, payoffDate: "2026-11-01" })
  })

  it("treats an already-paid-off balance as zero months remaining", () => {
    const result = calculateMortgagePayoff({ interestRate: 0.06, monthlyPayment: 200000, balanceAsOfDate: "2026-01-01", balanceAsOf: 0 }, new Date("2026-01-01"))
    expect(result).toEqual({ monthsRemaining: 0, payoffDate: "2026-01-01" })
  })

  it("counts the months from today, not from an older balance's own date", () => {
    const loan = { interestRate: 0, monthlyPayment: 1000_00, balanceAsOfDate: "2020-01-15", balanceAsOf: 120_000_00 }
    expect(calculateMortgagePayoff(loan, new Date("2020-01-15"))).toEqual({ monthsRemaining: 120, payoffDate: "2030-01-15" })
    expect(calculateMortgagePayoff(loan, new Date("2026-01-14"))).toEqual({ monthsRemaining: 49, payoffDate: "2030-01-15" })
    expect(calculateMortgagePayoff(loan, new Date("2031-01-01"))).toEqual({ monthsRemaining: 0, payoffDate: "2030-01-15" })
  })
})
