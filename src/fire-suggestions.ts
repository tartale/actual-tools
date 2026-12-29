import type { ActualConfig } from "./actual-helpers.ts"
import type { AccountDataSource } from "./account-data-source.ts"
import { ACCOUNT_TYPE_TRAITS } from "./fire-accounts.ts"
import type { ClassifiedAccount } from "./fire-accounts.ts"
import { checkDashboard } from "./fire-generate.ts"
import type { CheckOptions, CheckResult } from "./fire-generate.ts"
import { SEPP_METHODS } from "./fire-sepp.ts"
import type { SeppMethod } from "./fire-sepp.ts"

// The interest rate a 72(t) amortization is worked out at when the account has none set: the highest
// the IRS always allows (the limit is 5% or 120% of the federal mid-term rate, whichever is higher),
// and so the largest payment that needs no lookup.
export const SUGGESTED_SEPP_INTEREST_RATE = 0.05

export interface SuggestedAccount {
  accountId: string
  accountName: string
}

export interface SuggestedSeppAccount extends SuggestedAccount {
  // Only the methods that would do the job. Which to commit to is a single, unmodifiable choice.
  methodOptions: {
    method: SeppMethod
    // The first year's payment, as the simulation pays it.
    annualAmount: number
    // Set for amortization only; what annualAmount was worked out at.
    interestRate: number | null
    // When the money runs out with this elected, or null if it lasts the whole plan.
    depletionAge: number | null
    // Monte Carlo's success rate with this elected, 0 to 1.
    successRate: number | null
  }[]
}

export type Suggestion =
  | { kind: "rule-of-55"; accounts: SuggestedAccount[] }
  // together: no single account's payments are enough, so these only work all elected at once.
  | { kind: "sepp"; together: boolean; accounts: SuggestedSeppAccount[] }

export interface SuggestionsResult {
  // The one scenario suggestions were generated against -- see generateSuggestions' own doc
  // comment for why only the lowest configured retirement age is targeted.
  targetRetirementAge: number
  // When that scenario's money runs out as things stand, or null if it doesn't.
  depletionAge: number | null
  // Monte Carlo's success rate as things stand, 0 to 1.
  successRate: number | null
  suggestions: Suggestion[]
  // Set when the plan runs dry waiting for locked money and 72(t) payments from every account that
  // could make them still wouldn't get it there: when it would run out even so.
  seppFallsShortAt: number | null
}

// Function to decide whether a candidate what-if CheckResult is a real improvement over the
// baseline for the SAME single-scenario request (both were run with retirementAges: [age], so
// index 0 is always the scenario being compared) -- a later (or newly eliminated) Bridge
// depletion age, or a Monte Carlo success rate higher by more than simulation noise. Bridge's own
// mean-returns-no-volatility model has no such noise, so any real change there counts.
function isImprovement(baseline: CheckResult, candidate: CheckResult): boolean {
  const before = baseline.bridgeResults[0]
  const after = candidate.bridgeResults[0]
  const bridgeImproved = before != null && after != null && before.depletionAge != null && (after.depletionAge == null || after.depletionAge > before.depletionAge)
  return bridgeImproved || successGain(baseline, candidate) > 0.005
}

function successGain(baseline: CheckResult, candidate: CheckResult): number {
  const before = baseline.monteCarloResults[0]
  const after = candidate.monteCarloResults[0]
  return before != null && after != null ? after.successRate - before.successRate : 0
}

// Function to say whether a scenario's reachable money runs out while there is still locked money
// waiting to open -- the problem early access exists to solve.
function runsDryWaiting(result: CheckResult): boolean {
  const bridge = result.bridgeResults[0]
  return bridge?.depletionAge != null && bridge.nextUnlockAfterDepletion != null
}

// Function to say whether 72(t) payments improve the odds enough to be worth binding an account for
// five years or more: by at least 5 points, and by rescuing at least a quarter of the runs that fail
// without them. Without this, payments that only just cover the gap when every year is average would
// pass, though they'd leave the plan about as likely to fail as before. A plan Monte Carlo couldn't
// run at all isn't held to it.
function isWorthCommittingTo(baseline: CheckResult, candidate: CheckResult): boolean {
  const before = baseline.monteCarloResults[0]
  if (before == null) return true
  const gain = successGain(baseline, candidate)
  return gain >= 0.05 && gain >= 0.25 * (1 - before.successRate)
}

// Function to generate "you're eligible for an early-access option you haven't set, and it would
// help" suggestions -- issue #28: Rule of 55 (ruleOf55SeparationAge) and 72(t) payments
// (seppMethod/seppStartAge).
//
// Only the LOWEST configured retirement age is targeted (per the issue's own "only target the
// lowest age entered") -- that's the scenario most likely to benefit from earlier account access.
//
// Rule of 55 is suggested for any account where it helps at all, since using it commits to nothing.
// 72(t) payments are fixed, and commit an account for years, so they are only suggested when they do
// the job: the plan has to stop running dry before its locked money opens, and be substantially more
// likely to succeed. When one account's payments can't manage that, the fewest that can together are suggested as a set.
//
// Each candidate is tested with its own real checkDashboard call (accounts array locally modified,
// otherwise identical inputs) rather than re-deriving a cheaper approximation, so a suggestion can
// never disagree with what the page shows once it's applied. Only the first call goes to the network:
// the rest reuse its spending figure and balances.
export async function generateSuggestions(
  actualConfig: ActualConfig | null,
  dataSource: AccountDataSource,
  accounts: readonly ClassifiedAccount[],
  options: CheckOptions,
): Promise<SuggestionsResult | null> {
  if (options.retirementAges.length === 0) return null
  const targetRetirementAge = Math.min(...options.retirementAges)
  const cachedSource = withCachedBalances(dataSource)
  const scenarioOptions: CheckOptions = { ...options, retirementAges: [targetRetirementAge], chartHistoryYears: 0 }

  const baseline = await checkDashboard(actualConfig, cachedSource, accounts, scenarioOptions)
  const depletionAge = baseline.bridgeResults[0]?.depletionAge ?? null
  const result: SuggestionsResult = { targetRetirementAge, depletionAge, successRate: baseline.monteCarloResults[0]?.successRate ?? null, suggestions: [], seppFallsShortAt: null }
  if (baseline.bridgeResults[0] == null) return result

  const localOptions: CheckOptions = { ...scenarioOptions, fileModeSpend: { annualSpend: baseline.annualSpend, basis: baseline.spendBasis } }
  const checkWith = (changes: ReadonlyMap<string, Partial<ClassifiedAccount>>): Promise<CheckResult> =>
    checkDashboard(null, cachedSource, accounts.map((account) => ({ ...account, ...changes.get(account.id) })), localOptions)

  // Nothing to unlock (no lock to begin with), or already unconditionally accessible now -- either
  // way, there's no real option left for either mechanism to grant.
  const locked = accounts.filter((account) => account.accessAge != null && !account.earlyWithdrawalPenalty)

  const ruleOf55: SuggestedAccount[] = []
  for (const account of locked) {
    if (!ACCOUNT_TYPE_TRAITS[account.type].ruleOf55Eligible || account.ruleOf55SeparationAge != null || targetRetirementAge < 55) continue
    if (isImprovement(baseline, await checkWith(new Map([[account.id, { ruleOf55SeparationAge: targetRetirementAge }]])))) {
      ruleOf55.push({ accountId: account.id, accountName: account.name })
    }
  }
  if (ruleOf55.length > 0) result.suggestions.push({ kind: "rule-of-55", accounts: ruleOf55 })

  // IRC Sec. 72(t) SEPP elections apply to tax-deferred qualified retirement accounts -- not a Roth
  // (already has its own, different early-access rules for contributions) or a taxable account (no
  // early-withdrawal penalty concept applies there to begin with). Biggest first, so that the fewest
  // are needed when it takes several.
  const balances = new Map(await Promise.all(locked.map(async (account) => [account.id, await cachedSource.fetchAccountBalance(account.id)] as const)))
  const eligible = locked
    .filter((account) => account.taxTreatment === "tax-deferred" && account.seppMethod == null)
    .sort((a, b) => (balances.get(b.id) ?? 0) - (balances.get(a.id) ?? 0))
  const needed = runsDryWaiting(baseline)
  const doesTheJob = (candidate: CheckResult): boolean => !runsDryWaiting(candidate) && isWorthCommittingTo(baseline, candidate)
  const interestRateFor = (account: ClassifiedAccount, method: SeppMethod): number | null => (method === "amortization" ? (account.seppInterestRate ?? SUGGESTED_SEPP_INTEREST_RATE) : null)
  const elect = (chosen: readonly ClassifiedAccount[], method: SeppMethod): Promise<CheckResult> =>
    checkWith(new Map(chosen.map((account) => [account.id, { seppMethod: method, seppStartAge: targetRetirementAge, seppInterestRate: interestRateFor(account, method) }])))
  const optionFor = (account: ClassifiedAccount, method: SeppMethod, candidate: CheckResult): SuggestedSeppAccount["methodOptions"][number] => ({
    method,
    annualAmount: Math.round(candidate.bridgeResults[0]?.timeline[0]?.withdrawalsByAccountId?.[account.id] ?? 0),
    interestRate: interestRateFor(account, method),
    depletionAge: candidate.bridgeResults[0]?.depletionAge ?? null,
    successRate: candidate.monteCarloResults[0]?.successRate ?? null,
  })
  // A plan that runs out for good, with nothing left locked, isn't short of access. And without the
  // IRS life expectancy table there are no payments to work out.
  if (options.irsLifeExpectancy == null || eligible.length === 0 || (depletionAge != null && !needed)) return result

  const alone: SuggestedSeppAccount[] = []
  for (const account of eligible) {
    const methodOptions: SuggestedSeppAccount["methodOptions"] = []
    for (const method of SEPP_METHODS) {
      const candidate = await elect([account], method)
      if (doesTheJob(candidate)) methodOptions.push(optionFor(account, method, candidate))
    }
    if (methodOptions.length > 0) alone.push({ accountId: account.id, accountName: account.name, methodOptions })
  }
  if (alone.length > 0) {
    result.suggestions.push({ kind: "sepp", together: false, accounts: alone })
    return result
  }
  if (!needed) return result

  let fewest: { chosen: ClassifiedAccount[]; method: SeppMethod; candidate: CheckResult } | null = null
  for (const method of SEPP_METHODS) {
    for (let count = 2; count <= eligible.length && (fewest == null || count < fewest.chosen.length); count++) {
      const chosen = eligible.slice(0, count)
      const candidate = await elect(chosen, method)
      if (doesTheJob(candidate)) fewest = { chosen, method, candidate }
    }
  }
  if (fewest != null) {
    const { chosen, method, candidate } = fewest
    result.suggestions.push({ kind: "sepp", together: true, accounts: chosen.map((account) => ({ accountId: account.id, accountName: account.name, methodOptions: [optionFor(account, method, candidate)] })) })
  } else {
    const everything = await Promise.all(SEPP_METHODS.map((method) => elect(eligible, method)))
    if (everything.every(runsDryWaiting)) {
      result.seppFallsShortAt = Math.max(...everything.map((candidate) => candidate.bridgeResults[0]?.depletionAge ?? 0))
    }
  }
  return result
}

// Function to remember each balance after its first fetch, for the many near-identical checks above.
function withCachedBalances(dataSource: AccountDataSource): AccountDataSource {
  const balances = new Map<string, Promise<number>>()
  return {
    fetchAccounts: () => dataSource.fetchAccounts(),
    fetchAccountHistory: (accountIds, currentAge, maxYears) => dataSource.fetchAccountHistory(accountIds, currentAge, maxYears),
    fetchAccountBalance(accountId) {
      const known = balances.get(accountId) ?? dataSource.fetchAccountBalance(accountId)
      balances.set(accountId, known)
      return known
    },
  }
}
