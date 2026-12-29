import { seppAmount } from "./fire-sepp.ts"
import { rmdScheduleFor } from "./fire-rmd.ts"
import type { RmdSchedule } from "./fire-rmd.ts"
import type { IrsLifeExpectancyTable } from "./irs-life-expectancy.ts"
import { addMonthsToDate, formatUsd } from "./actual-helpers.ts"
import { contributionsInYear, costBasisOf, isPortfolioCategory } from "./fire-accounts.ts"
import type { ClassifiedAccount, TaxTreatment } from "./fire-accounts.ts"
import { ALLOCATION_PRESET_RETURNS, EARLY_WITHDRAWAL_PENALTY_RATE, WITHDRAWAL_TAX_RATES, effectiveAccessAge, withdrawalTaxRateFor } from "./fire-dashboard.ts"
import type { RetirementIncomeStream } from "./fire-dashboard.ts"
import type { MonteCarloSummary } from "./fire-monte-carlo.ts"
import { estimateMagi } from "./federal-tax-brackets.ts"
import type { FederalTaxBrackets, FilingStatus } from "./federal-tax-brackets.ts"

export type FindingLevel = "fail" | "warn" | "info" | "ok"

export interface Finding {
  level: FindingLevel
  title: string
  detail: string[]
}

export interface MortgageDetails {
  // Decimal, e.g. 0.065 for 6.5% -- matches this repo's convention for rates everywhere else
  // (safeWithdrawalRate, ALLOCATION_PRESET_RETURNS, ...).
  interestRate: number
  monthlyPayment: number
  balanceAsOfDate: string
  balanceAsOf: number
  // Extra paid toward principal every month, on top of monthlyPayment. Entirely fungible with it
  // for this formula's purposes -- interest accrues on the declining balance regardless of which
  // "bucket" a dollar came from, so it's simply added to the payment below.
  extraMonthlyPrincipal?: number
}

export interface MortgagePayoff {
  // From today, not from the balance's own date. 0 once the payoff date has passed.
  monthsRemaining: number
  payoffDate: string
}

// Function to count the months from one date to a later one, rounding a part month up. 0 if it has
// already passed.
function monthsUntil(payoffDate: string, asOf: Date): number {
  const [year, month, day] = payoffDate.split("-").map(Number) as [number, number, number]
  const months = (year - asOf.getUTCFullYear()) * 12 + (month - 1 - asOf.getUTCMonth()) + (day > asOf.getUTCDate() ? 1 : 0)
  return Math.max(0, months)
}

// Function to project a standard amortizing loan forward from its own stated balance/date (not
// Actual's ledger balance for the account -- a real mortgage servicer's payoff balance often isn't
// what a synced or manually-tracked Actual account reflects, so this is deliberately its own
// independent anchor point) to a payoff date, using the standard fixed-payment amortization
// formula. Returns an error, not a nonsensical date, when the payment doesn't even cover the
// interest accruing each month -- the balance would grow forever, not reach zero.
export function calculateMortgagePayoff(details: MortgageDetails, asOf: Date = new Date()): MortgagePayoff | { error: string } {
  const monthlyRate = details.interestRate / 12
  // Extra principal is just more cash applied to the same declining balance every month -- the
  // amortization math below has no notion of "scheduled" vs. "extra," so the two are summed once
  // here rather than threaded through separately.
  const payment = details.monthlyPayment + (details.extraMonthlyPrincipal ?? 0)
  if (details.balanceAsOf <= 0) {
    return { monthsRemaining: 0, payoffDate: details.balanceAsOfDate }
  }
  if (monthlyRate === 0) {
    if (payment <= 0) {
      return { error: "Monthly payment must be greater than zero." }
    }
    const payoffDate = addMonthsToDate(details.balanceAsOfDate, Math.ceil(details.balanceAsOf / payment))
    return { monthsRemaining: monthsUntil(payoffDate, asOf), payoffDate }
  }
  const monthlyInterest = details.balanceAsOf * monthlyRate
  if (payment <= monthlyInterest) {
    return { error: "Payment doesn't cover the interest accruing each month -- the balance would grow, not shrink." }
  }
  const payoffDate = addMonthsToDate(details.balanceAsOfDate, Math.ceil(-Math.log(1 - (details.balanceAsOf * monthlyRate) / payment) / Math.log(1 + monthlyRate)))
  return { monthsRemaining: monthsUntil(payoffDate, asOf), payoffDate }
}

// A 72(t) election as the simulations apply it. From startAge up to (not including) endAge the
// account pays out its scheduled amount every year, needed or not, and is otherwise still locked:
// taking more or less than the schedule breaks the election and brings the penalty back for every
// payment already made.
export interface SeppSchedule {
  startAge: number
  endAge: number
  // The RMD method works its payment out again from each year's balance; amortization fixes it once.
  recalculated: boolean
  payment: (balance: number, age: number) => number
}

// How long 72(t) payments have to continue, at the least.
const SEPP_MINIMUM_YEARS = 5

// Function to work out an account's 72(t) schedule for one retirement age, or null when it has none
// that matters: not elected, or already open some other way by the time it would start. Payments
// start at retirement at the earliest, since nobody would elect them while still earning. Null
// without the IRS life expectancy table too, which leaves the account locked until its normal age.
function seppScheduleFor(account: ClassifiedAccount, retirementAge: number, table: IrsLifeExpectancyTable | null): SeppSchedule | null {
  const { seppMethod, seppStartAge, seppInterestRate } = account
  const accessAge = effectiveAccessAge(account, retirementAge)
  if (seppMethod == null || seppStartAge == null || table == null || accessAge == null || account.accessAge == null) return null
  const startAge = Math.max(seppStartAge, retirementAge)
  if (startAge >= accessAge) return null
  return {
    startAge,
    endAge: Math.max(startAge + SEPP_MINIMUM_YEARS, account.accessAge),
    recalculated: seppMethod === "rmd",
    payment: (balance, age) => seppAmount(seppMethod, balance, age, seppInterestRate, table),
  }
}

// Function to work out how much of an account its 72(t) payments add up to by the time they end, as
// a share of its balance today. For Monte Carlo, whose engine can only open a whole pot at an age:
// that share opens at the start and the rest stays locked until the end.
export function seppShareOf(account: BridgeAccount): number {
  if (account.sepp == null) return 0
  const { startAge, endAge, recalculated, payment } = account.sepp
  const opening = 100_000_000_000 // Payments scale with the balance, so any large one gives the share.
  let balance = opening
  let scheduled: number | null = null
  let share = 0
  for (let age = startAge; age < endAge; age++) {
    if (scheduled == null || recalculated) scheduled = payment(balance, age)
    const paid = Math.min(balance, scheduled)
    share += paid / opening / Math.pow(1 + account.returnMean, age - startAge)
    balance = (balance - paid) * (1 + account.returnMean)
  }
  return Math.min(1, share)
}

// One portfolio account reduced to just what the bridge projection needs. accessAge here is
// already Rule-of-55 adjusted (see effectiveAccessAge) -- this type deliberately has no notion of
// why an age is what it is.
export interface BridgeAccount {
  id: string
  name: string
  balance: number
  accessAge: number | null
  annualContribution: number
  // In cents, as of today -- see costBasisOf.
  costBasis: number | null
  // Same fields and meaning as ClassifiedAccount's own.
  contributionIncreaseRate: number | null
  contributionIncreaseAmount: number | null
  // Employer-match inputs, same fields and meaning as ClassifiedAccount's own -- null throughout
  // for any account without an employer match configured, in which case contributionsInYear
  // adds no match every year, same as today's behavior before these existed. Salary grows at
  // salaryColaRate every accumulation year (see the accumulation loop below); annualContribution
  // itself (the employee's own side) does not grow -- same flat-nominal treatment it's always had.
  annualSalary: number | null
  employerMatchRate: number | null
  employerMatchCapRate: number | null
  salaryColaRate: number
  returnMean: number
  withdrawalTaxRate: number
  // The account's own normal accessAge (pre-Rule-of-55, pre-early-withdrawal-penalty) -- when set,
  // a withdrawal from this account in a year before this age owes EARLY_WITHDRAWAL_PENALTY_RATE on
  // top of withdrawalTaxRate; from this age on, withdrawalTaxRate alone applies, same as if this
  // were never set. Null for an account that isn't using the early-withdrawal-penalty option (or
  // has no accessAge to begin with). See simulateBridge's own withdrawal-phase loop for where this
  // is actually applied, and fire-dashboard.ts's effectiveAccessAge for what grants the early
  // access this prices.
  earlyWithdrawalPenaltyUntilAge: number | null
  // Same field, same meaning, as ClassifiedAccount's own withdrawalOrder (see fire-accounts.ts) --
  // reused here rather than re-invented so setting an order once (in the account editor) governs
  // both Actual's own Monte Carlo widget AND this app's bridge/MAGI simulation, instead of the two
  // silently disagreeing about draw order. See allocateWithdrawal below for how this is applied.
  withdrawalOrder: number | null
  // Null unless this account pays out under a 72(t) election -- see seppScheduleFor.
  sepp: SeppSchedule | null
  // Null unless this account has to make required minimum distributions -- see rmdScheduleFor.
  rmd: RmdSchedule | null
  // Whether this account's own ClassifiedAccount.taxTreatment is "tax-deferred" -- set by
  // toBridgeAccounts. simulateBridge itself has no notion of WHY this matters (fire-generate.ts's
  // %FPL ceiling is the one caller that does -- see allocateWithdrawal's own taxDeferredCap
  // parameter), it just needs to know which pots that cap applies to.
  isTaxDeferred: boolean
  // The account's own full ClassifiedAccount.taxTreatment (isTaxDeferred above is just the one
  // boolean slice of this the withdrawal-tiering logic cares about) -- carried through purely for
  // BridgeResult's own accounts projection, so the Bridge table can show a real type badge
  // (tax-deferred/tax-free/taxable/none) instead of a collapsed boolean.
  taxTreatment: TaxTreatment
}

// Function to split one year's net withdrawal need across a set of already-reachable (accessible)
// accounts -- shared by simulateBridge's own withdrawal-phase loop (which uses this to actually
// decrement balances) and fire-generate.ts's MAGI/ACA estimate (which uses this to work out how
// much of a hypothetical withdrawal would come from which account, without re-simulating a whole
// trajectory), so the two can never disagree about where a dollar came from the way they used to
// (accessibleTaxDeferredShare used to guess a tax-deferred SHARE of the accessible balance instead
// of asking this same allocation, which is exactly why enabling the early-withdrawal-penalty option
// on a large 401(k) could spike the MAGI estimate even with a smaller, untouched taxable/cash pot
// still sitting there -- simulateBridge itself drew from both proportionally, by balance, with no
// way to prefer one pot over another).
//
// Sequential (drain pots strictly in withdrawalOrder, ascending, with any unset order sorting last)
// the moment ANY given account carries a withdrawalOrder -- otherwise proportional, today's
// long-standing default (each pot contributes its balance-weighted share), so a plan that's never
// touched the withdrawal-order UI keeps behaving exactly as it always has.
function coreAllocate(accounts: readonly { balance: number; withdrawalTaxRate: number; withdrawalOrder: number | null }[], netNeed: number): { grossByIndex: number[] } {
  if (accounts.some((account) => account.withdrawalOrder != null)) {
    const order = accounts.map((account, index) => ({ account, index })).sort((a, b) => (a.account.withdrawalOrder ?? Infinity) - (b.account.withdrawalOrder ?? Infinity))
    const grossByIndex: number[] = accounts.map(() => 0)
    let remaining = netNeed
    for (const { account, index } of order) {
      if (remaining <= 0) break
      const capacity = account.balance * (1 - account.withdrawalTaxRate)
      if (capacity <= remaining) {
        // Drain this pot completely and move to the next one in order.
        grossByIndex[index] = account.balance
        remaining -= capacity
      } else {
        // This pot alone covers what's left -- withdraw exactly enough gross to net it, then stop.
        grossByIndex[index] = account.withdrawalTaxRate < 1 ? remaining / (1 - account.withdrawalTaxRate) : account.balance
        remaining = 0
      }
    }
    return { grossByIndex }
  }
  const total = accounts.reduce((sum, account) => sum + account.balance, 0)
  const netPerGross = total > 0 ? accounts.reduce((sum, account) => sum + (account.balance / total) * (1 - account.withdrawalTaxRate), 0) : 0
  const gross = netPerGross > 0 ? netNeed / netPerGross : 0
  const grossByIndex = accounts.map((account) => (total > 0 ? gross * (account.balance / total) : 0))
  return { grossByIndex }
}

// Function to split a FIXED gross dollar budget across accounts, by withdrawalOrder (sequential)
// or balance share (proportional) -- same preference coreAllocate uses, but the number handed in
// is already a gross figure to divide, not a net need to gross up (so, unlike coreAllocate, this
// doesn't need withdrawalTaxRate at all). Used only by allocateWithdrawal's own taxDeferredCap
// tier, where the cap is inherently a gross ceiling (a %FPL/MAGI ceiling is a function of gross
// withdrawal, from estimateMagi), not a net one.
function coreAllocateGrossBudget(accounts: readonly { balance: number; withdrawalOrder: number | null }[], grossBudget: number): { grossByIndex: number[] } {
  if (accounts.some((account) => account.withdrawalOrder != null)) {
    const order = accounts.map((account, index) => ({ account, index })).sort((a, b) => (a.account.withdrawalOrder ?? Infinity) - (b.account.withdrawalOrder ?? Infinity))
    const grossByIndex: number[] = accounts.map(() => 0)
    let remaining = grossBudget
    for (const { account, index } of order) {
      if (remaining <= 0) break
      const draw = Math.min(account.balance, remaining)
      grossByIndex[index] = draw
      remaining -= draw
    }
    return { grossByIndex }
  }
  const total = accounts.reduce((sum, account) => sum + account.balance, 0)
  const grossByIndex = accounts.map((account) => (total > 0 ? grossBudget * (account.balance / total) : 0))
  return { grossByIndex }
}

export interface WithdrawalAllocation {
  // Parallel to the accounts array passed in -- how much GROSS money (before its own tax rate) came
  // out of each account this year.
  grossByIndex: number[]
  // Total NET money these accounts could produce if fully drained -- the same figure regardless of
  // allocation order (it only depends on which accounts are reachable and their own balance/rate),
  // so this is what the caller compares the year's net need against to detect depletion.
  totalNetCapacity: number
}
// taxDeferredCap (null by default): the %FPL-ceiling caller in fire-generate.ts -- when given,
// this is a GROSS dollar ceiling on tax-deferred withdrawal ALONE this year (see simulateBridge's
// own taxDeferredWithdrawalCapAt), not a hard limit. Three tiers:
//   1. tax-deferred, up to taxDeferredCap GROSS, for as much of netNeed as it covers -- drawn
//      FIRST, not held back for non-taxable to cover instead. Confirmed live (2026-09-21) that
//      preferring non-taxable here, as an earlier version of this tiering did, leaves real
//      %FPL-ceiling headroom unused in any year non-taxable alone already covers spend: the
//      tax-deferred balance just keeps compounding untouched instead, building toward a bigger
//      balance (and a bigger eventual tax bill, once forced out later or by RMDs) instead of
//      smoothing that same lifetime income across more years while it's cheap to do so. Only
//      actually capped when the need-driven gross would exceed taxDeferredCap; otherwise this
//      just covers the real need normally, same as an uncapped tier would (never draws MORE than
//      needed just because the cap allows it).
//   2. everything else, for whatever's left of netNeed after (1). Selling an account with a cost
//      basis realizes gains, which raise MAGI, so once those reach gainsCap the rest comes from
//      accounts that realize none (cash, Roth), and goes past the cap only when those run out.
//      Without gains to limit, nothing here is held back.
//   3. tax-deferred AGAIN, past its own cap, for whatever's STILL left once non-taxable is ALSO
//      exhausted -- a real spending need beats a MAGI target, the same "last resort" principle
//      withdrawalOrder's own overflow already uses (see coreAllocate's sequential branch).
export function allocateWithdrawal(
  accounts: readonly { balance: number; withdrawalTaxRate: number; withdrawalOrder: number | null; isTaxDeferred: boolean; realizedGainShare?: number }[],
  netNeed: number,
  taxDeferredCap: number | null = null,
  gainsCap: number | null = null,
): WithdrawalAllocation {
  const totalNetCapacity = accounts.reduce((total, account) => total + account.balance * (1 - account.withdrawalTaxRate), 0)
  const grossByIndex: number[] = accounts.map(() => 0)
  const remainingBalance = accounts.map((account) => account.balance)
  const allIndices = accounts.map((_, index) => index)

  // Runs coreAllocate against just the given indices' CURRENT remaining balance, merges the result
  // into grossByIndex/remainingBalance, and returns how much NET need it actually covered (which
  // can be less than requested once a subset's own capacity runs out). Clamps `need` to this
  // subset's own remaining net capacity first -- coreAllocate's proportional branch doesn't cap a
  // single sub-call to a subset's own balance (an over-request there just scales every share up
  // past 100%, same as the top-level, pre-tiering caller already tolerated, trusting a NET-capacity
  // check made before ever using the numbers) -- but a middle tier here has no such check of its
  // own, so skipping the clamp would silently push a subset's remainingBalance negative.
  const allocateAmong = (indices: number[], need: number): number => {
    if (need <= 0 || indices.length === 0) return 0
    const subsetCapacity = indices.reduce((sum, index) => sum + (remainingBalance[index] as number) * (1 - (accounts[index] as (typeof accounts)[number]).withdrawalTaxRate), 0)
    const clampedNeed = Math.min(need, subsetCapacity)
    if (clampedNeed <= 0) return 0
    const subset = indices.map((index) => ({ ...(accounts[index] as (typeof accounts)[number]), balance: remainingBalance[index] as number }))
    const { grossByIndex: subGross } = coreAllocate(subset, clampedNeed)
    let covered = 0
    indices.forEach((index, position) => {
      const gross = subGross[position] as number
      grossByIndex[index] = (grossByIndex[index] as number) + gross
      remainingBalance[index] = (remainingBalance[index] as number) - gross
      covered += gross * (1 - (accounts[index] as (typeof accounts)[number]).withdrawalTaxRate)
    })
    return covered
  }

  // Same idea as allocateAmong above, but for a FIXED gross budget rather than a net need -- see
  // coreAllocateGrossBudget's own doc comment for why this tier needs its own variant.
  const allocateAmongGrossCapped = (indices: number[], grossBudget: number): number => {
    if (grossBudget <= 0 || indices.length === 0) return 0
    const subsetBalance = indices.reduce((sum, index) => sum + (remainingBalance[index] as number), 0)
    const clampedGross = Math.min(grossBudget, subsetBalance)
    if (clampedGross <= 0) return 0
    const subset = indices.map((index) => ({ balance: remainingBalance[index] as number, withdrawalOrder: (accounts[index] as (typeof accounts)[number]).withdrawalOrder }))
    const { grossByIndex: subGross } = coreAllocateGrossBudget(subset, clampedGross)
    let coveredNet = 0
    indices.forEach((index, position) => {
      const gross = subGross[position] as number
      grossByIndex[index] = (grossByIndex[index] as number) + gross
      remainingBalance[index] = (remainingBalance[index] as number) - gross
      coveredNet += gross * (1 - (accounts[index] as (typeof accounts)[number]).withdrawalTaxRate)
    })
    return coveredNet
  }

  if (taxDeferredCap == null) {
    allocateAmong(allIndices, netNeed)
    return { grossByIndex, totalNetCapacity }
  }
  const nonTaxDeferredIdx = allIndices.filter((index) => !(accounts[index] as (typeof accounts)[number]).isTaxDeferred)
  const taxDeferredIdx = allIndices.filter((index) => (accounts[index] as (typeof accounts)[number]).isTaxDeferred)
  let remaining = netNeed
  // Tier 1: tax-deferred, up to taxDeferredCap -- drawn FIRST (see this function's own doc comment
  // for why preferring non-taxable here left real ceiling headroom sitting unused). Only actually
  // capped when the need-driven gross would exceed taxDeferredCap -- otherwise covering the real
  // (smaller) need normally already stays under it, with nothing to clamp.
  const taxDeferredSubset = taxDeferredIdx.map((index) => ({ ...(accounts[index] as (typeof accounts)[number]), balance: remainingBalance[index] as number }))
  const neededGrossTotal = coreAllocate(taxDeferredSubset, remaining).grossByIndex.reduce((sum, gross) => sum + gross, 0)
  remaining -= neededGrossTotal <= taxDeferredCap ? allocateAmong(taxDeferredIdx, remaining) : allocateAmongGrossCapped(taxDeferredIdx, taxDeferredCap)
  // Tier 2: everything else, for whatever's left, holding gains to gainsCap where it can.
  const gainShareAt = (index: number): number => (accounts[index] as (typeof accounts)[number]).realizedGainShare ?? 0
  const unlimited = nonTaxDeferredIdx.map((index) => remainingBalance[index] as number)
  const covered = allocateAmong(nonTaxDeferredIdx, remaining)
  const gains = nonTaxDeferredIdx.reduce((sum, index) => sum + (grossByIndex[index] as number) * gainShareAt(index), 0)
  if (gainsCap == null || gains <= gainsCap) {
    remaining -= covered
  } else {
    // Over the cap: keep each account's share of the gains but scale them all down to fit, then
    // cover the difference from accounts that realize none before coming back for more.
    const kept = gainsCap / gains
    nonTaxDeferredIdx.forEach((index, position) => {
      const gross = gainShareAt(index) > 0 ? (grossByIndex[index] as number) * kept : 0
      grossByIndex[index] = gross
      remainingBalance[index] = (unlimited[position] as number) - gross
      remaining -= gross * (1 - (accounts[index] as (typeof accounts)[number]).withdrawalTaxRate)
    })
    remaining -= allocateAmong(nonTaxDeferredIdx.filter((index) => gainShareAt(index) === 0), remaining)
    remaining -= allocateAmong(nonTaxDeferredIdx.filter((index) => gainShareAt(index) > 0), remaining)
  }
  // Tier 3: tax-deferred again, overflow past the cap -- last resort, only once non-taxable is
  // ALSO exhausted.
  allocateAmong(taxDeferredIdx, remaining)
  return { grossByIndex, totalNetCapacity }
}

// Function to resolve one account's ACTUAL withdrawal tax rate for a specific age -- its flat
// withdrawalTaxRate, plus EARLY_WITHDRAWAL_PENALTY_RATE on top for any age before
// earlyWithdrawalPenaltyUntilAge (unset for an account not using that option, in which case this
// is just withdrawalTaxRate itself, every year). Age-dependent, so this can't be baked into
// BridgeAccount as a single number the way withdrawalTaxRate itself is -- resolved fresh each year
// inside simulateBridge's own withdrawal-phase loop, and again by fire-generate.ts's MAGI/ACA
// estimate (see allocateWithdrawal above), which needs the SAME per-account rate at a given age to
// stay consistent with what simulateBridge itself would actually do.
//
// gainShare is how much of the account's balance is gain rather than cost basis (see gainShareOf);
// only the gain is taxed. 1, the whole withdrawal, for an account with no cost basis set.
export function withdrawalTaxRateAt(account: BridgeAccount, age: number, gainShare = 1): number {
  const penalty = account.earlyWithdrawalPenaltyUntilAge != null && age < account.earlyWithdrawalPenaltyUntilAge ? EARLY_WITHDRAWAL_PENALTY_RATE : 0
  return account.withdrawalTaxRate * gainShare + penalty
}

// Function to work out how much of a balance is gain rather than what was paid in. Nothing is, once
// a fall in value has left the balance below its basis.
function gainShareOf(balance: number, costBasis: number | null): number {
  if (costBasis == null) return 1
  return balance > 0 ? Math.max(0, 1 - costBasis / balance) : 0
}

// Function to project an account's gain share forward to targetAge: contributions raise the basis,
// growth doesn't. For Monte Carlo, whose engine takes one fixed tax rate per account.
export function projectedGainShare(account: BridgeAccount, currentAge: number, targetAge: number): number {
  let costBasis = account.costBasis
  if (costBasis == null) return 1
  for (let age = currentAge; age < targetAge; age++) {
    costBasis += contributionsInYear(account, account.annualContribution, age - currentAge)
  }
  return gainShareOf(projectAccountBalance([account], currentAge, targetAge), costBasis)
}

// Balances are whole cents, but the proportional split across pots is floating-point, so a year's
// funding check can land a hair under its target purely from rounding. Treat anything within a
// cent as funded -- without this, a scenario reports depleting a year earlier than it does.
const FUNDING_TOLERANCE_CENTS = 1

export interface BridgeResult {
  retirementAge: number
  accessibleAtRetirement: number
  lockedAtRetirement: number
  // The age at which the accessible pool can no longer fund a full year of spending, or null if it
  // funds every year through planToAge.
  depletionAge: number | null
  // The earliest age at which any money locked at retirement becomes available, or null if nothing
  // is locked. This is the first tranche, not necessarily all of it.
  nextUnlockAge: number | null
  // How much was still locked at the moment the reachable pool ran dry, and when the next tranche
  // of it would have opened. Access ages come in tiers (Rule of 55 at 55, everything else at 59),
  // so surviving past the *first* unlock proves nothing -- these two are what separate a real
  // bridging gap from having simply outspent a fully-unlocked portfolio.
  lockedAtDepletion: number
  nextUnlockAfterDepletion: number | null
  // One point per simulated year from retirementAge onward, for charting the burndown -- not a
  // reinterpretation of the simulation, just what it already computes at each step, exposed.
  // Ends at depletionAge (whatever is left the moment it can't cover a full year) when the
  // scenario depletes, or at planToAge when it doesn't; never continues past either. accessible +
  // locked at the first point always equals accessibleAtRetirement + lockedAtRetirement above.
  timeline: BridgeYear[]
  // Real (not simulated) accessible/locked balances for up to a few years before currentAge --
  // see historicalBridgeYear below. A separate array, not a prefix spliced onto timeline, because
  // it's real history, unlike accumulation right below. Empty when the accounts don't have that
  // much transaction history to look back on. Its own last point and accumulation's own first
  // point always agree (both are just "today"), so a chart can join them into one line.
  history: BridgeYear[]
  // One point per year from currentAge through retirementAge (inclusive of both ends), tracking
  // the same accessible/locked split as history/timeline but PROJECTED forward -- contributions
  // and mean growth, no withdrawals yet -- rather than read off real transactions. This is what
  // connects history's real "now" to timeline's own first point (retirementAge) instead of a gap:
  // the same reasoning as the rest of this file, that mean returns with no volatility is a
  // deliberately optimistic story worth showing, not a real forecast. Its last point always equals
  // timeline's own first one exactly (both are accessibleAtRetirement/lockedAtRetirement), so a
  // chart can join the two into one line the same way. A single point (nothing to connect) when
  // retirementAge equals currentAge.
  accumulation: BridgeYear[]
  // A slim projection of this scenario's own accounts (not the full internal BridgeAccount shape)
  // -- lets a client build per-account table columns/headers (see BridgeYear's own
  // balancesByAccountId/withdrawalsByAccountId) without a second round trip for account metadata.
  // Same order every time (accounts' own array order), so a column layout built from this once
  // stays valid across every point in timeline/accumulation.
  accounts: { id: string; name: string; isTaxDeferred: boolean; taxTreatment: TaxTreatment; accessAge: number | null }[]
}

export interface BridgeYear {
  age: number
  accessibleBalance: number
  lockedBalance: number
  // The plan's own cost of living that age -- inflation and every configured ExpenseAdjustment
  // applied, but income (pension/Social Security/debt payoff) NOT netted out, so this reads as a
  // stable, ever-growing expenses figure rather than one that mysteriously drops the moment a
  // pension starts (or, for an age before currentAge, the same formula run backward -- what
  // expenses were worth in this plan's terms back then, not a claim about what was really spent).
  // Income still reduces the portfolio withdrawal that drives the balance line itself -- see
  // simulateBridge's own spend calculation -- this field just isn't where that reduction shows up.
  // Set on every point going forward from simulateBridge/historicalBridgeYear alike; optional only
  // because a caller that never passes one (a test fixture, say) shouldn't be forced to fabricate a
  // figure it doesn't have.
  projectedSpend?: number
  // How much of THIS year's real withdrawal (as simulateBridge's own allocateWithdrawal call
  // actually split it, against this year's real, already-evolved account balances) came from a
  // tax-deferred account -- the authoritative figure fire-generate.ts's magiInputsAt reads for the
  // MAGI finding and the ACA cliff crossings, rather than that code re-deriving its own guess.
  // Undefined for accumulation/history points (no withdrawal happens before retirement) and for
  // the final planToAge point when the scenario funds all the way through (that point is just an
  // ending-balance snapshot, one year past the last one a withdrawal was ever computed for).
  grossTaxDeferredWithdrawal?: number
  // The direct counterpart of grossTaxDeferredWithdrawal above, same computation with
  // isTaxDeferred inverted -- set (or left undefined) at exactly the same points, for exactly the
  // same reasons.
  grossNonTaxDeferredWithdrawal?: number
  // How much of this year's withdrawals was gain, from accounts with a cost basis set.
  realizedGains?: number
  // Gross dollars moved from a tax-deferred account into a Roth one THIS year (a same-owner
  // internal transfer, not a withdrawal -- the money never leaves the portfolio, and moves
  // dollar-for-dollar with no withdrawalTaxRate applied, the same "doesn't gross up for the tax
  // itself" simplification magiFinding's own detail text already states for an ordinary
  // withdrawal: the real tax owed on converting is a separate real-world cash cost this model
  // doesn't track leaving from anywhere). Counts as ordinary income for MAGI purposes exactly like
  // grossTaxDeferredWithdrawal does (see estimateMagi's own rothConversionAmount parameter) without
  // itself funding any of the year's real spending -- see simulateBridge's own
  // rothConversionAmountAt parameter for why this exists (issue #29: keeping MAGI at or above the
  // ACA subsidy floor once non-taxable/pension/SS income alone would otherwise fall under it).
  // Undefined under the same conditions as grossTaxDeferredWithdrawal, plus whenever no conversion
  // was needed or possible that year (the common case).
  rothConversionAmount?: number
  // How much of grossTaxDeferredWithdrawal was required minimum distributions. Undefined in a year
  // without any.
  requiredDistributions?: number
  // Every account's own balance at this point, keyed by BridgeAccount.id -- set alongside
  // accessibleBalance/lockedBalance at both the accumulation and withdrawal-phase push sites (the
  // same `balances` array simulateBridge already tracks, just also exposed per-account instead of
  // only as the aggregate accessible/locked split). See BridgeResult's own `accounts` field for
  // each id's name/type/accessAge.
  balancesByAccountId?: Record<string, number>
  // How much was actually withdrawn from each account THIS year, keyed by BridgeAccount.id -- the
  // per-account breakdown of grossTaxDeferredWithdrawal/grossNonTaxDeferredWithdrawal above, from
  // the same allocation. Undefined under the same conditions as grossTaxDeferredWithdrawal
  // (accumulation/history points, and the final funded scenario's own ending-balance snapshot).
  withdrawalsByAccountId?: Record<string, number>
  // Estimated MAGI for this year, and that MAGI as a percent of the (inflation-adjusted) federal
  // poverty guideline -- set by fire-generate.ts's own enrichment pass once a scenario's timeline
  // is built (simulateBridge itself has no notion of tax brackets or poverty guidelines), reusing
  // the exact same magiInputsAt/estimateMagi/inflateGuideline this scenario's own MAGI finding and
  // ACA cliff crossing already use, so this can never disagree with either. magi is set whenever
  // filing status and the tax-bracket table are loaded; pctFPL additionally needs household size
  // and the poverty guidelines table -- both undefined otherwise, same "absent, not an error"
  // convention as the rest of the ACA/MAGI machinery.
  magi?: number
  pctFPL?: number
}

// Function to split a one-shot snapshot of accounts (a historical balance as of some past age, or
// any other static balance figure) into accessible/locked totals -- the same accessAge rule
// simulateBridge's own internal splitAt applies to its year-by-year MUTATED balances, but usable
// here against toBridgeAccounts' plain, unchanging balance snapshot instead. projectedSpend is
// passed in rather than computed here (unlike simulateBridge's own inline version) since this
// function has no notion of annualSpend/inflationMean/incomeStreams of its own -- see this
// BridgeYear field's own doc comment for what the figure means for an age before currentAge.
export function historicalBridgeYear(accounts: readonly BridgeAccount[], age: number, projectedSpend?: number): BridgeYear {
  let accessibleBalance = 0
  let lockedBalance = 0
  for (const account of accounts) {
    if (account.accessAge == null || age >= account.accessAge) {
      accessibleBalance += account.balance
    } else {
      lockedBalance += account.balance
    }
  }
  return { age, accessibleBalance, lockedBalance, projectedSpend }
}

// Function to project one or more accounts' balances forward from currentAge to targetAge --
// contributions then mean growth, every year, no withdrawals -- the exact same per-year model
// simulateBridge's own accumulation phase applies, just for an arbitrary single age rather than a
// whole scenario's timeline. Used for a figure like a Rule of 55 boost's dollar amount: how much
// will actually be in this account by the age it unlocks, not what's in it today.
export function projectAccountBalance(accounts: readonly BridgeAccount[], currentAge: number, targetAge: number): number {
  return accounts.reduce((total, account) => {
    let value = account.balance
    for (let age = currentAge; age < targetAge; age++) {
      value = (value + contributionsInYear(account, account.annualContribution, age - currentAge)) * (1 + account.returnMean)
    }
    return total + value
  }, 0)
}

// Function to pick where distributions that aren't needed get reinvested: the taxable account with the
// highest expected return, as the likeliest to be the brokerage one.
function reinvestmentIndex(accounts: readonly BridgeAccount[]): number | null {
  let best: number | null = null
  accounts.forEach((account, index) => {
    if (account.taxTreatment === "taxable" && (best == null || account.returnMean > (accounts[best] as BridgeAccount).returnMean)) best = index
  })
  return best
}

// Function to make a taxable account for them when the plan has none. It grows as the accounts they
// come from do, since moving the money doesn't change how it's invested.
function reinvestmentPotFor(accounts: readonly BridgeAccount[], planToAge: number): BridgeAccount | null {
  const sources = accounts.filter((account) => account.rmd != null && account.rmd.startAge < planToAge)
  if (sources.length === 0 || reinvestmentIndex(accounts) != null) return null
  const total = sources.reduce((sum, account) => sum + account.balance, 0)
  return {
    id: "reinvested-distributions",
    name: "Reinvested distributions",
    balance: 0,
    accessAge: null,
    annualContribution: 0,
    costBasis: 0,
    contributionIncreaseRate: null,
    contributionIncreaseAmount: null,
    annualSalary: null,
    employerMatchRate: null,
    employerMatchCapRate: null,
    salaryColaRate: 0,
    returnMean: sources.reduce((sum, account) => sum + account.returnMean * (total > 0 ? account.balance / total : 1 / sources.length), 0),
    withdrawalTaxRate: WITHDRAWAL_TAX_RATES.taxable,
    earlyWithdrawalPenaltyUntilAge: null,
    withdrawalOrder: null,
    sepp: null,
    rmd: null,
    isTaxDeferred: false,
    taxTreatment: "taxable",
  }
}

// Function to project a single retirement-age scenario forward at mean returns with no
// volatility, tracking only whether the *accessible* pool can fund each year -- the same
// accessible-only funding rule Actual's own Monte Carlo engine applies, minus the randomness.
// That makes this a best case: a scenario that depletes here depletes in essentially every
// simulated run, which is what makes it worth reporting without re-implementing the simulation.
export function simulateBridge(
  planAccounts: readonly BridgeAccount[],
  currentAge: number,
  retirementAge: number,
  planToAge: number,
  annualSpend: number,
  inflationMean: number,
  incomeStreams: readonly RetirementIncomeStream[] = [],
  // Called once per withdrawal-phase year (age) to get a GROSS dollar cap on this year's
  // tax-deferred draw -- see allocateWithdrawal's own taxDeferredCap parameter for the tiering
  // this feeds into (non-tax-deferred drawn first, uncapped; tax-deferred capped at this).
  // simulateBridge has no notion of WHY a cap might be wanted (a %FPL/MAGI ceiling, in
  // fire-generate.ts's one caller) -- undefined (the default), or the callback returning null for
  // a given age, both mean that year passes null through, today's behavior unchanged.
  // Takes the year's realized gains, which use up part of the same MAGI ceiling.
  taxDeferredWithdrawalCapAt?: (age: number, realizedGains: number) => number | null,
  // Called once per withdrawal-phase year, after that year's real withdrawal is known, to get the
  // desired GROSS Roth-conversion amount for the year (issue #29's ACA subsidy floor -- keep MAGI
  // at or above a target once non-taxable/pension/SS alone would otherwise land it under). Takes
  // the real grossTaxDeferredWithdrawal so the caller (fire-generate.ts) can compute the exact
  // conversion still needed to reach the floor without simulateBridge itself knowing anything
  // about tax brackets or FPL guidelines -- same separation of concerns as
  // taxDeferredWithdrawalCapAt above. simulateBridge clamps the returned amount to whatever
  // tax-deferred balance is actually reachable that year; undefined (the default), or the callback
  // returning 0, both mean no conversion happens.
  rothConversionAmountAt?: (age: number, grossTaxDeferredWithdrawal: number, realizedGains: number) => number,
  // Called once per year (accumulation and withdrawal phases alike -- a known future expense
  // change is just as real before retirement as after) to get that age's own net effect of every
  // configured ExpenseAdjustment, split the same way annualSpend/incomeStreams already are:
  // `inflating` is a today's-dollars figure netted in BEFORE the year's inflationFactor is
  // applied (same treatment annualSpend/incomeStreams already get, so it grows in step with
  // everything else); `fixed` is a nominal figure added AFTER, untouched, for an adjustment that
  // shouldn't grow with inflation (a fixed loan payment, say). Both signed: positive increases
  // spend, negative reduces it. simulateBridge has no notion of what an "adjustment" represents,
  // same reasoning as taxDeferredWithdrawalCapAt above -- undefined (the default) means no
  // adjustment any year, unchanged from before this parameter existed.
  expenseAdjustmentAt?: (age: number) => { inflating: number; fixed: number },
  // Called once per withdrawal-phase year to get that year's own GROSS annual withdrawal cap for
  // every HSA account with an active restriction (issue #59), keyed by account id -- an HSA not
  // present in the returned map that year is unrestricted, drawn from normally alongside every
  // other account. Restricted HSAs are drawn FIRST, up to their own cap, reducing the net need
  // before the normal multi-account allocation below ever runs (same "most tax-advantaged pot
  // first" preference taxDeferredWithdrawalCapAt's own tiering already applies to tax-deferred vs.
  // non-taxable) -- but UNLIKE that cap, there's no last-resort overflow tier: a restricted HSA
  // simply isn't available beyond its own cap this year, full stop, since the whole point is a
  // real eligibility limit (non-medical HSA withdrawals have their own, worse tax treatment this
  // app doesn't model), not a soft preference. HSA's own withdrawalTaxRate is always 0
  // (tax-free), so gross and net are the same figure here -- no separate netting needed the way
  // allocateWithdrawal's own tiers require. undefined (the default) means no HSA is ever
  // restricted, unchanged from before this parameter existed.
  hsaWithdrawalCapAt?: (age: number) => ReadonlyMap<string, number>,
  // The other half of taxDeferredWithdrawalCapAt's MAGI ceiling: how much gain the year has room
  // for, given the tax-deferred money it has to take regardless (72(t) payments).
  realizedGainsCapAt?: (age: number, grossTaxDeferredWithdrawal: number) => number | null,
): BridgeResult {
  const reinvestmentPot = reinvestmentPotFor(planAccounts, planToAge)
  const accounts = reinvestmentPot != null ? [...planAccounts, reinvestmentPot] : planAccounts
  const reinvestIndex = reinvestmentIndex(accounts)
  let reinvested = false
  const balances = accounts.map((account) => account.balance)
  const costBases = accounts.map((account) => account.costBasis)
  const seppPayments: (number | null)[] = accounts.map(() => null)
  // After-tax money a 72(t) payment brought in beyond what its year needed, kept for the next.
  let carriedCash = 0
  // Every account's own current balance, keyed by id -- snapshotted onto each BridgeYear alongside
  // the aggregate accessible/locked split (see BridgeYear's own balancesByAccountId doc comment).
  const balancesByAccountId = (): Record<string, number> => Object.fromEntries(accounts.map((account, index) => [account.id, balances[index] as number]))
  const isAccessible = (account: BridgeAccount, age: number): boolean => account.accessAge == null || age >= account.accessAge
  // Shared by the retirement-age split below and the timeline recording further down, so the two
  // never disagree about what "accessible at this age" means.
  const splitAt = (age: number): { accessible: number; locked: number } => {
    let accessible = carriedCash
    let locked = 0
    accounts.forEach((account, index) => {
      if (isAccessible(account, age)) {
        accessible += balances[index] as number
      } else {
        locked += balances[index] as number
      }
    })
    return { accessible, locked }
  }
  const timeline: BridgeYear[] = []
  // See BridgeResult's own doc comment on this field -- one point per year of the accumulation
  // phase, ending on retirementAge itself so it shares that exact point with timeline's own first
  // one (both come from the same splitAt(retirementAge)).
  const accumulation: BridgeYear[] = []

  let accessibleAtRetirement = 0
  let lockedAtRetirement = 0
  let capturedSplit = false
  let depletionAge: number | null = null
  let lockedAtDepletion = 0
  let nextUnlockAfterDepletion: number | null = null

  const recordDepletion = (age: number): void => {
    depletionAge = age
    lockedAtDepletion = accounts.reduce(
      (total, account, index) => total + (isAccessible(account, age) ? 0 : (balances[index] as number)),
      0,
    )
    const pending = accounts.filter((account) => account.accessAge != null && account.accessAge > age).map((account) => account.accessAge as number)
    nextUnlockAfterDepletion = pending.length > 0 ? Math.min(...pending) : null
  }

  for (let age = currentAge; age < planToAge; age++) {
    // Pension/Social Security are entered as today's-dollars figures, same as annualSpend, so the
    // offset is netted out before inflating the result rather than after -- keeps guaranteed
    // income growing in step with spend under this same inflation assumption, rather than fixed in
    // nominal terms and shrinking in real value every year. Computed for every age, not just once
    // withdrawals start -- living expenses (and a stream that starts before retirement, like an
    // early debt payoff) are still real pre-retirement, just funded by a paycheck instead of the
    // portfolio. `spend` (net of income) is what actually drives the withdrawal below -- the
    // portfolio only needs to cover what income doesn't -- while `grossSpend` is the figure every
    // point recorded this iteration (the capturedSplit snapshot below included) carries as its own
    // projectedSpend (see BridgeYear's own doc comment for why that one stays gross).
    // Netted at annualAmount * (1 - withdrawalTaxRate), not the raw gross figure -- withdrawalTaxRate
    // defaults to 0 (every stream except an "other" income one with a real rate, see
    // RetirementIncomeStream's own doc comment), so this is unchanged for Social
    // Security streams and only actually reduces the netted amount for the new case.
    const incomeAtAge = incomeStreams.filter((stream) => stream.startAge <= age).reduce((sum, stream) => sum + stream.annualAmount * (1 - (stream.withdrawalTaxRate ?? 0)), 0)
    // See expenseAdjustmentAt's own doc comment above for why this splits into an inflating (today's-
    // dollars, netted in here) and a fixed (nominal, added after inflating below) part.
    const { inflating: inflatingAdjustment, fixed: fixedAdjustment } = expenseAdjustmentAt != null ? expenseAdjustmentAt(age) : { inflating: 0, fixed: 0 }
    const inflationFactor = Math.pow(1 + inflationMean, age - currentAge)
    // Floored at 0 AFTER fixedAdjustment (not before) -- a large enough fixed reduction (a
    // downsize, a payoff) can only ever bring real spend down to zero, never negative, the same
    // as annualSpend/income already could before this parameter existed.
    const spend = Math.max(0, (annualSpend + inflatingAdjustment - incomeAtAge) * inflationFactor + fixedAdjustment)
    const grossSpend = Math.max(0, (annualSpend + inflatingAdjustment) * inflationFactor + fixedAdjustment)

    if (!capturedSplit && age >= retirementAge) {
      const split = splitAt(age)
      accessibleAtRetirement = split.accessible
      lockedAtRetirement = split.locked
      accumulation.push({ age, accessibleBalance: split.accessible, lockedBalance: split.locked, projectedSpend: grossSpend, balancesByAccountId: balancesByAccountId() })
      capturedSplit = true
    }

    // Recorded every year of the withdrawal phase, not just at the moments the summary fields
    // above care about -- this is the actual line the chart draws. Kept as a reference (not just
    // pushed and forgotten) so the withdrawal-phase branch below can fill in this same point's own
    // grossTaxDeferredWithdrawal/grossNonTaxDeferredWithdrawal/withdrawalsByAccountId once the
    // allocation for the year is actually known.
    let thisYearBridge: BridgeYear | null = null
    if (age >= retirementAge) {
      const split = splitAt(age)
      thisYearBridge = { age, accessibleBalance: split.accessible, lockedBalance: split.locked, projectedSpend: grossSpend, balancesByAccountId: balancesByAccountId() }
      timeline.push(thisYearBridge)
    } else {
      const split = splitAt(age)
      accumulation.push({ age, accessibleBalance: split.accessible, lockedBalance: split.locked, projectedSpend: grossSpend, balancesByAccountId: balancesByAccountId() })
    }

    if (age < retirementAge) {
      accounts.forEach((account, index) => {
        const contributed = contributionsInYear(account, account.annualContribution, age - currentAge)
        balances[index] = (balances[index] as number) + contributed
        const costBasis = costBases[index]
        if (costBasis != null) costBases[index] = costBasis + contributed
      })
    } else {
      const reachable = accounts.map((account, index) => index).filter((index) => isAccessible(accounts[index] as BridgeAccount, age))
      const reachableTotal = reachable.reduce((total, index) => total + (balances[index] as number), 0)
      // 72(t) payments come out first and whether or not they're needed.
      const seppWithdrawalsByAccountId: Record<string, number> = {}
      let seppTaxDeferred = 0
      let seppTotal = 0
      let cash = carriedCash
      accounts.forEach((account, index) => {
        if (account.sepp == null || age < account.sepp.startAge || age >= account.sepp.endAge) return
        if (seppPayments[index] == null || account.sepp.recalculated) seppPayments[index] = account.sepp.payment(balances[index] as number, age)
        const paid = Math.min(balances[index] as number, seppPayments[index])
        balances[index] = (balances[index] as number) - paid
        seppWithdrawalsByAccountId[account.id] = paid
        seppTotal += paid
        if (account.isTaxDeferred) seppTaxDeferred += paid
        cash += paid * (1 - withdrawalTaxRateAt(account, age))
      })
      // Required minimum distributions are the same, but what isn't needed goes back into a taxable
      // account rather than waiting as cash: unlike a 72(t) schedule, they never stop.
      const rmdByIndex: number[] = accounts.map(() => 0)
      let rmdNet = 0
      accounts.forEach((account, index) => {
        if (account.rmd == null || age < account.rmd.startAge || seppWithdrawalsByAccountId[account.id] != null) return
        const paid = Math.min(balances[index] as number, account.rmd.amount(balances[index] as number, age))
        balances[index] = (balances[index] as number) - paid
        rmdByIndex[index] = paid
        rmdNet += paid * (1 - withdrawalTaxRateAt(account, age))
      })
      const rmdTotal = rmdByIndex.reduce((sum, paid) => sum + paid, 0)
      const forcedTaxDeferred = seppTaxDeferred + rmdTotal
      cash += rmdNet
      const cashUsed = Math.min(cash, spend)
      const toReinvest = Math.min(cash - cashUsed, rmdNet)
      if (toReinvest > 0 && reinvestIndex != null) {
        balances[reinvestIndex] = (balances[reinvestIndex] as number) + toReinvest
        const costBasis = costBases[reinvestIndex]
        if (costBasis != null) costBases[reinvestIndex] = costBasis + toReinvest
        reinvested = true
      }
      carriedCash = cash - cashUsed - toReinvest
      if (reachableTotal <= FUNDING_TOLERANCE_CENTS && (cash === 0 || spend - cashUsed > FUNDING_TOLERANCE_CENTS)) {
        recordDepletion(age)
        break
      }
      // A restricted HSA (issue #59) is drawn FIRST, up to its own cap, reducing the net need
      // before the normal multi-account allocation below ever sees it -- see hsaWithdrawalCapAt's
      // own doc comment for why there's no last-resort overflow tier the way taxDeferredCap has.
      const hsaCapsThisYear = hsaWithdrawalCapAt != null ? hsaWithdrawalCapAt(age) : null
      const restrictedIdx = hsaCapsThisYear != null ? reachable.filter((index) => hsaCapsThisYear.has((accounts[index] as BridgeAccount).id)) : []
      const unrestrictedIdx = restrictedIdx.length > 0 ? reachable.filter((index) => !restrictedIdx.includes(index)) : reachable
      let remainingSpend = spend - cashUsed
      const hsaWithdrawalsByAccountId: Record<string, number> = {}
      for (const index of restrictedIdx) {
        const account = accounts[index] as BridgeAccount
        const cap = hsaCapsThisYear!.get(account.id) as number
        // HSA's own withdrawalTaxRate is always 0 (tax-free) -- gross and net are the same figure.
        const draw = Math.min(balances[index] as number, cap, remainingSpend)
        if (draw > 0) {
          balances[index] = (balances[index] as number) - draw
          remainingSpend -= draw
          hsaWithdrawalsByAccountId[account.id] = draw
        }
      }

      // See allocateWithdrawal's own doc comment -- proportional (today's long-standing default) or
      // sequential (drain pots in withdrawalOrder), depending on whether any reachable account has
      // an order set.
      const gainShares = unrestrictedIdx.map((index) => gainShareOf(balances[index] as number, costBases[index] ?? null))
      const withdrawable = unrestrictedIdx.map((index, position) => {
        const account = accounts[index] as BridgeAccount
        return { balance: balances[index] as number, withdrawalTaxRate: withdrawalTaxRateAt(account, age, gainShares[position]), withdrawalOrder: account.withdrawalOrder, isTaxDeferred: account.isTaxDeferred, realizedGainShare: costBases[index] != null ? (gainShares[position] as number) : 0 }
      })
      const gainsCap = realizedGainsCapAt != null ? realizedGainsCapAt(age, forcedTaxDeferred) : null
      const allocateGiven = (gains: number) => {
        const cap = taxDeferredWithdrawalCapAt != null ? taxDeferredWithdrawalCapAt(age, gains) : null
        return allocateWithdrawal(withdrawable, remainingSpend, cap != null ? Math.max(0, cap - forcedTaxDeferred) : null, gainsCap)
      }
      // Only an account with a cost basis says how much of a withdrawal is gain.
      const gainsFrom = ({ grossByIndex }: WithdrawalAllocation) =>
        unrestrictedIdx.reduce((sum, index, position) => sum + (costBases[index] != null ? (grossByIndex[position] as number) * (gainShares[position] as number) : 0), 0)
      // The cap depends on the gains, and the gains on how much the cap pushes onto taxable
      // accounts, so repeat until they agree. Each round can only lower the cap and raise the gains,
      // by less each time, so this settles -- in a handful of rounds unless nearly all of it is gain.
      let allocation = allocateGiven(0)
      let realizedGains = gainsFrom(allocation)
      if (taxDeferredWithdrawalCapAt != null && realizedGains > 0) {
        for (let round = 0; round < 200; round++) {
          allocation = allocateGiven(realizedGains)
          const settled = gainsFrom(allocation)
          const change = Math.abs(settled - realizedGains)
          realizedGains = settled
          if (change < 1) break
        }
      }
      if (allocation.totalNetCapacity < remainingSpend - FUNDING_TOLERANCE_CENTS) {
        recordDepletion(age)
        break
      }
      if (thisYearBridge != null) {
        thisYearBridge.grossTaxDeferredWithdrawal = unrestrictedIdx.reduce(
          (sum, index, position) => sum + ((accounts[index] as BridgeAccount).isTaxDeferred ? (allocation.grossByIndex[position] as number) : 0),
          forcedTaxDeferred,
        )
        // HSA's own capped draw folds in here too (isTaxDeferred is always false for it, same as
        // if it had gone through the normal allocation above), so this plus
        // grossTaxDeferredWithdrawal above still sums to every dollar withdrawn this year.
        thisYearBridge.grossNonTaxDeferredWithdrawal =
          unrestrictedIdx.reduce((sum, index, position) => sum + ((accounts[index] as BridgeAccount).isTaxDeferred ? 0 : (allocation.grossByIndex[position] as number)), 0) +
          Object.values(hsaWithdrawalsByAccountId).reduce((sum, draw) => sum + draw, 0) +
          (seppTotal - seppTaxDeferred)
        if (rmdTotal > 0) thisYearBridge.requiredDistributions = rmdTotal
        thisYearBridge.realizedGains = realizedGains
        thisYearBridge.withdrawalsByAccountId = {
          ...seppWithdrawalsByAccountId,
          ...hsaWithdrawalsByAccountId,
          ...Object.fromEntries(unrestrictedIdx.map((index, position) => [(accounts[index] as BridgeAccount).id, (allocation.grossByIndex[position] as number) + (rmdByIndex[index] as number)])),
        }
      }
      unrestrictedIdx.forEach((index, position) => {
        const costBasis = costBases[index]
        const balance = balances[index] as number
        if (costBasis != null && balance > 0) costBases[index] = costBasis * (1 - (allocation.grossByIndex[position] as number) / balance)
        balances[index] = (balances[index] as number) - (allocation.grossByIndex[position] as number)
      })

      // Roth conversion (issue #29's ACA subsidy floor) -- a same-owner transfer, not a
      // withdrawal, so it's applied AFTER the real withdrawal above (using whatever's left in each
      // tax-deferred account once that's settled) but still BEFORE this year's growth below, same
      // timing as the withdrawal itself. Source accounts are restricted to reachable ones, same as
      // an ordinary withdrawal (see this function's own isAccessible) -- real conversions from a
      // still-locked account are technically penalty-free too, but treating "locked" uniformly
      // here avoids a whole separate no-penalty-on-conversion carve-out for a rare case. The
      // destination is NOT restricted to reachable accounts: receiving a conversion isn't a
      // withdrawal, so a Roth account that's still locked for withdrawal purposes can still
      // receive one.
      if (thisYearBridge != null && rothConversionAmountAt != null) {
        const desiredConversion = rothConversionAmountAt(age, thisYearBridge.grossTaxDeferredWithdrawal ?? 0, realizedGains)
        if (desiredConversion > 0) {
          const taxDeferredSourceIdx = reachable.filter((index) => (accounts[index] as BridgeAccount).isTaxDeferred)
          const rothDestIdx = accounts.map((_, index) => index).filter((index) => (accounts[index] as BridgeAccount).taxTreatment === "tax-free")
          const availableToConvert = taxDeferredSourceIdx.reduce((sum, index) => sum + (balances[index] as number), 0)
          const clampedConversion = Math.min(desiredConversion, availableToConvert)
          if (clampedConversion > 0 && rothDestIdx.length > 0) {
            const sourceSubset = taxDeferredSourceIdx.map((index) => ({ balance: balances[index] as number, withdrawalOrder: (accounts[index] as BridgeAccount).withdrawalOrder }))
            const { grossByIndex: convertedByPosition } = coreAllocateGrossBudget(sourceSubset, clampedConversion)
            taxDeferredSourceIdx.forEach((index, position) => {
              balances[index] = (balances[index] as number) - (convertedByPosition[position] as number)
            })
            // One destination pot, not a proportional split across every Roth account -- the
            // lowest-withdrawalOrder one, same "sequential, lowest order first" tiebreak this
            // file already uses for a withdrawal's own order-based accounts.
            const destIndex = [...rothDestIdx].sort((a, b) => ((accounts[a] as BridgeAccount).withdrawalOrder ?? Infinity) - ((accounts[b] as BridgeAccount).withdrawalOrder ?? Infinity))[0] as number
            balances[destIndex] = (balances[destIndex] as number) + clampedConversion
            thisYearBridge.rothConversionAmount = clampedConversion
          }
        }
      }
    }

    accounts.forEach((account, index) => {
      balances[index] = (balances[index] as number) * (1 + account.returnMean)
    })
  }

  const unlockAges = accounts
    .filter((account) => account.accessAge != null && account.accessAge > retirementAge)
    .map((account) => account.accessAge as number)

  // Only when the plan was funded through to the end -- a depleted scenario's timeline already
  // ends exactly where the simulation itself stopped, and extending it past that would be drawing
  // a year the simulation never actually ran.
  if (depletionAge === null) {
    const split = splitAt(planToAge)
    timeline.push({ age: planToAge, accessibleBalance: split.accessible, lockedBalance: split.locked, balancesByAccountId: balancesByAccountId() })
  }

  return {
    retirementAge,
    accessibleAtRetirement,
    lockedAtRetirement,
    depletionAge,
    nextUnlockAge: unlockAges.length > 0 ? Math.min(...unlockAges) : null,
    lockedAtDepletion,
    nextUnlockAfterDepletion,
    timeline,
    accumulation,
    // Real transaction history isn't available in here (simulateBridge only ever sees a single
    // snapshot balance per account) -- the caller (checkDashboard) fills this in itself, the same
    // way it already attaches retirementAge-independent data like ruleOf55Boosts.
    history: [],
    accounts: (reinvested ? accounts : planAccounts).map((account) => ({ id: account.id, name: account.name, isTaxDeferred: account.isTaxDeferred, taxTreatment: account.taxTreatment, accessAge: account.accessAge })),
  }
}

// Function to turn a bridge projection into a reportable finding. A scenario that never depletes
// passes; one that depletes before its locked money unlocks is the real failure this whole
// analysis exists to catch; one that depletes after everything has already unlocked is a plain
// "you ran out", not a bridging problem.
export function bridgeFinding(result: BridgeResult, planToAge: number): Finding {
  const total = result.accessibleAtRetirement + result.lockedAtRetirement
  const share = total > 0 ? Math.round((result.accessibleAtRetirement / total) * 1000) / 10 : 0
  const split = [
    `${formatUsd(result.accessibleAtRetirement)} reachable at retirement (${share}%)` +
      (result.lockedAtRetirement > 0 && result.nextUnlockAge != null
        ? `, ${formatUsd(result.lockedAtRetirement)} locked (earliest unlock at age ${result.nextUnlockAge})`
        : ""),
  ]

  if (result.depletionAge === null) {
    return { level: "ok", title: `age ${result.retirementAge} -- funds every year until age ${planToAge}.`, detail: split }
  }
  if (result.nextUnlockAfterDepletion != null) {
    const gap = result.nextUnlockAfterDepletion - result.depletionAge
    return {
      level: "fail",
      title: `age ${result.retirementAge} -- reachable money runs out at age ${result.depletionAge}, ${gap} yr${gap === 1 ? "" : "s"} before the next ${formatUsd(result.lockedAtDepletion)} unlocks at age ${result.nextUnlockAfterDepletion}.`,
      detail: [...split, "This is already the best case -- mean returns, no volatility -- so simulations will also likely fail at this age."],
    }
  }
  return {
    level: "warn",
    title: `age ${result.retirementAge} -- runs out at age ${result.depletionAge}, short of age ${planToAge}.`,
    detail: [...split, "Everything has unlocked by then, so this is a shortfall, not a bridging problem."],
  }
}

// Function to find the earliest retirement age (currentAge through planToAge, inclusive) whose own
// simulateBridge/bridgeFinding comes back "ok" -- issue #67's reverse-solved "earliest viable
// retirement age," reusing the exact same per-age computation checkDashboard's own bridgeResults
// already does for the user's chosen candidate ages (fire-generate.ts), just scanned across every
// age in range instead of only those candidates. A linear scan, not a binary search: viability
// isn't guaranteed monotonic in retirement age across this app's full feature set -- the ACA
// subsidy cliff and SEPP/Rule-of-55 access-age boundaries can each shift which years are reachable
// in ways a binary search's monotonicity assumption could get wrong (see acaCliffCrossings' own
// doc comment in fire-generate.ts, which notes the same non-monotonicity for a related scan). Cheap
// enough to scan in full: a pure function over a handful of accounts and at most a few dozen
// candidate ages, nothing like a Monte Carlo run. Returns null when no age in range is viable.
export function earliestViableRetirementAge(
  accounts: readonly ClassifiedAccount[],
  balances: ReadonlyMap<string, number>,
  annualContributions: ReadonlyMap<string, number>,
  currentAge: number,
  planToAge: number,
  annualSpend: number,
  inflationMean: number,
  incomeStreams: readonly RetirementIncomeStream[] = [],
  taxDeferredWithdrawalCapAt?: (age: number, realizedGains: number) => number | null,
  rothConversionAmountAt?: (age: number, grossTaxDeferredWithdrawal: number, realizedGains: number) => number,
  expenseAdjustmentAt?: (age: number) => { inflating: number; fixed: number },
  hsaWithdrawalCapAt?: (age: number) => ReadonlyMap<string, number>,
  realizedGainsCapAt?: (age: number, grossTaxDeferredWithdrawal: number) => number | null,
  irsLifeExpectancy: IrsLifeExpectancyTable | null = null,
  birthYear: number | null = null,
): number | null {
  for (let retirementAge = currentAge; retirementAge <= planToAge; retirementAge++) {
    const bridgeAccounts = toBridgeAccounts(accounts, balances, annualContributions, retirementAge, irsLifeExpectancy, birthYear)
    const result = simulateBridge(
      bridgeAccounts,
      currentAge,
      retirementAge,
      planToAge,
      annualSpend,
      inflationMean,
      incomeStreams,
      taxDeferredWithdrawalCapAt,
      rothConversionAmountAt,
      expenseAdjustmentAt,
      hsaWithdrawalCapAt,
      realizedGainsCapAt,
    )
    if (bridgeFinding(result, planToAge).level === "ok") return retirementAge
  }
  return null
}

// Function to turn one retirement age's estimated MAGI into prose, read alongside bridgeFinding's
// own funding-status finding for the same age (checkDashboard appends this right after it). Always
// "info" -- IRMAA thresholds aren't vendored, so this never passes or fails anything on its own,
// just states the estimate. `aca`, when given, adds this same point-in-time MAGI's own %FPL to the
// title -- NOT whether/when it crosses the 400% subsidy cliff, which is inherently a "when does
// this happen" fact across a scenario's whole trajectory, not a single point in time the way this
// finding is, so THAT lives as a chart marker instead (see acaCliffCrossings in fire-generate.ts and
// renderBridgeChart in app.js). grossTaxDeferredWithdrawal is the caller's own estimate (see
// checkDashboard in fire-generate.ts): the withdrawal need for the year, times whatever share of
// the ACCESSIBLE portfolio at this age is tax-deferred -- a 401(k) still locked behind its own
// accessAge contributes nothing, the same accessibility rule simulateBridge itself applies, so this
// doesn't overstate MAGI for the early-retirement/FIRE case this app is built around (tax-deferred
// money routinely still locked at the chosen retirement age). Not grossed up for the tax itself
// (that would be circular with the rate being estimated here) -- still an approximation, not an
// exact figure, and says so in its own detail text.
export function magiFinding(
  retirementAge: number,
  pensionIncome: number,
  socialSecurityBenefit: number,
  grossTaxDeferredWithdrawal: number,
  // The real Roth conversion simulateBridge's own trajectory applied this year (see BridgeYear's
  // own doc comment) -- issue #29's MAGI floor. Zero on any plan that never set acaFloorPctFpl, so
  // existing callers/tests need no changes.
  rothConversionAmount: number,
  filingStatus: FilingStatus,
  table: FederalTaxBrackets,
  // A single dollar figure, not the raw table/householdSize -- the caller (fire-generate.ts) is the
  // one that knows this age's distance from currentAge, and so is the one that inflates the
  // published (fixed, single-year) guideline forward to THIS age's nominal dollars before handing
  // it here; this function only ever formats a ratio, never decides what the guideline is worth at
  // a given age.
  aca: { targetGuideline: number } | null,
  realizedGains = 0,
): Finding {
  const estimate = estimateMagi({ grossTaxDeferredWithdrawal, rothConversionAmount, pensionIncome, socialSecurityBenefit, realizedGains }, filingStatus, table)
  const marginalPct = Math.round(estimate.marginalRate * 1000) / 10
  const effectivePct = Math.round(estimate.effectiveRate * 1000) / 10
  const fplNote = aca ? ` (${Math.round((estimate.magi / aca.targetGuideline) * 1000) / 10}% FPL)` : ""
  return {
    level: "info",
    title: `age ${retirementAge} -- est. MAGI ${formatUsd(estimate.magi)}${fplNote} puts you in the ${marginalPct}% federal bracket (${effectivePct}% effective).`,
    detail: [
      `${formatUsd(grossTaxDeferredWithdrawal)} tax-deferred, ${formatUsd(pensionIncome)} pension, ${formatUsd(estimate.taxableSocialSecurity)} taxable Social Security -- taxable income ${formatUsd(estimate.taxableIncome)} after the standard deduction.`,
      ...(estimate.socialSecurityBenefit > estimate.taxableSocialSecurity ? [`MAGI also counts the ${formatUsd(estimate.socialSecurityBenefit - estimate.taxableSocialSecurity)} of Social Security that isn't taxed, as the ACA does.`] : []),
      // Only shown when it actually happened -- most plans never set the ACA floor this exists for.
      ...(rothConversionAmount > 0 ? [`Includes a ${formatUsd(rothConversionAmount)} Roth conversion to keep MAGI at the ACA subsidy floor.`] : []),
      ...(realizedGains > 0 ? [`MAGI includes ${formatUsd(realizedGains)} of investment gains, which are taxed at their own rate rather than in this bracket.`] : []),
      "A rough estimate, not a line from Form 1040: excludes still-locked accounts, doesn't gross up for the tax itself.",
    ],
  }
}

// Function to turn one age's Monte Carlo result into prose, the same way bridgeFinding does for
// the bridge simulation -- read alongside the fan chart built from the same result, not a second
// computation of anything. 90%/50% success-rate bands are a common, defensible planning
// convention (comfortably funded / worth a second look), not a value this app derives from
// anything upstream -- reasonable thresholds, not a precise cutoff.
export function monteCarloFinding(result: MonteCarloSummary, currentAge: number, retirementAge: number, planToAge: number): Finding {
  const successPct = Math.round(result.successRate * 100)
  const detail = [`Median ending balance ${formatUsd(result.medianEndingBalance)}.`]
  if (result.successRate >= 1) {
    return { level: "ok", title: `age ${retirementAge} -- every simulated run funds the plan through age ${planToAge}.`, detail }
  }
  if (result.medianDepletionYear != null) {
    detail.push(`Depleted runs typically ran out around age ${currentAge + result.medianDepletionYear}.`)
  }
  const level: FindingLevel = result.successRate >= 0.9 ? "ok" : result.successRate >= 0.5 ? "warn" : "fail"
  return {
    level,
    title: `age ${retirementAge} -- ${successPct}% of ${result.simulationCount.toLocaleString()} simulated runs fund the plan through age ${planToAge}.`,
    detail,
  }
}

// Function to reduce one classified account to the fields simulateBridge cares about (shared by
// both the ordinary single-entry case and the Roth-basis split below, so the growth/return logic
// only lives in one place).
function bridgeReturnMean(account: ClassifiedAccount): number {
  // Same per-field override-over-preset-default resolution as fire-dashboard.ts's
  // returnAssumptionsFor, but never throws -- an account with no preset at all (never classified
  // into the portfolio with one) contributes 0 growth rather than failing the whole read-only
  // analysis.
  const presetDefaultMean = account.allocationPreset != null ? ALLOCATION_PRESET_RETURNS[account.allocationPreset].mean : null
  return account.customReturnMean ?? presetDefaultMean ?? 0
}

// Function to build bridge inputs from classified accounts plus live balances and derived annual
// contributions, keyed by account id. Non-portfolio accounts (debt/cash/other) are dropped, and an
// account with no allocation preset (or a "custom" one with nothing entered yet) contributes
// nothing to growth rather than silently assuming one or failing the whole analysis -- this is a
// read-only Check pass, not the stricter Generate path (see buildPot/returnAssumptionsFor, which
// throws on the same incomplete "custom" config since a dashboard genuinely can't be built without it).
//
// A roth-ira account with rothBasis set splits into two synthetic entries instead of one: IRC
// Sec. 408A(d)(4)'s ordering rule lets a Roth IRA's own contributions (and conversions, not
// modeled here) be withdrawn tax- and penalty-free at any age, before touching earnings -- unlike
// every other retirement account here, and unlike a Roth 401(k)/403(b) pre-rollover, which has no
// such rule. This is deliberately NOT threaded into the Monte Carlo dashboard widget Actual itself
// simulates: Actual's own pot format has no way to give one account two different access ages
// without either double-counting its balance or hand-entering a starting balance that drifts from
// reality on every regenerate. Scoped to this bridge/Check analysis only, which is this app's own
// pure function with no such constraint. The basis-side entry is where an ongoing contribution
// goes too -- a new Roth contribution IS new basis.
export function toBridgeAccounts(
  accounts: readonly ClassifiedAccount[],
  balances: ReadonlyMap<string, number>,
  annualContributions: ReadonlyMap<string, number>,
  retirementAge: number,
  irsLifeExpectancy: IrsLifeExpectancyTable | null = null,
  birthYear: number | null = null,
): BridgeAccount[] {
  const rmd = rmdScheduleFor(birthYear, irsLifeExpectancy)
  return accounts.filter((account) => isPortfolioCategory(account.category)).flatMap((account) => {
    const balance = balances.get(account.id) ?? 0
    const returnMean = bridgeReturnMean(account)
    const withdrawalTaxRate = withdrawalTaxRateFor(account)
    const sepp = seppScheduleFor(account, retirementAge, irsLifeExpectancy)
    const accessAge = sepp != null ? sepp.endAge : effectiveAccessAge(account, retirementAge)
    // The account's own normal accessAge, not the effective one -- effectiveAccessAge is what
    // GRANTS the early access the penalty prices, so using its own output as the penalty's cutoff
    // would make the penalty apply to zero years (accessAge already reads null once the penalty
    // flag is set). Meaningless when there's no accessAge to begin with (a taxable/HSA/cash
    // account, say) -- nothing for the penalty to have shortened.
    const earlyWithdrawalPenaltyUntilAge = account.earlyWithdrawalPenalty && account.accessAge != null ? account.accessAge : null

    if (account.type === "roth-ira" && account.rothBasis != null && account.rothBasis > 0) {
      // Clamped, not just subtracted -- a market drop since the contributions were made can leave
      // the live balance below the cumulative basis, and you can't withdraw money that isn't there.
      const basisPortion = Math.min(account.rothBasis, balance)
      const growthPortion = balance - basisPortion
      return [
        {
          id: `${account.id}-basis`,
          name: `${account.name} (basis)`,
          balance: basisPortion,
          accessAge: null,
          sepp: null,
          rmd: null,
          annualContribution: annualContributions.get(account.id) ?? 0,
          costBasis: null,
          contributionIncreaseRate: account.contributionIncreaseRate,
          contributionIncreaseAmount: account.contributionIncreaseAmount,
          annualSalary: account.annualSalary,
          employerMatchRate: account.employerMatchRate,
          employerMatchCapRate: account.employerMatchCapRate,
          salaryColaRate: account.salaryColaRate ?? 0,
          returnMean,
          withdrawalTaxRate,
          // Contributed basis is already unconditionally accessible (IRC Sec. 408A(d)(4)) -- the
          // penalty option has nothing left to grant here.
          earlyWithdrawalPenaltyUntilAge: null,
          // Same order as the account's own -- basis and growth are one user-configured pot split
          // into two synthetic entries, not two independently orderable ones.
          withdrawalOrder: account.withdrawalOrder,
          // A Roth IRA's taxTreatment is never "tax-deferred" -- both synthetic entries share the
          // one parent account's own value, same as withdrawalOrder above.
          isTaxDeferred: account.taxTreatment === "tax-deferred",
          taxTreatment: account.taxTreatment,
        },
        {
          id: `${account.id}-growth`,
          name: `${account.name} (growth)`,
          balance: growthPortion,
          accessAge,
          sepp,
          rmd: null,
          annualContribution: 0,
          costBasis: null,
          contributionIncreaseRate: null,
          contributionIncreaseAmount: null,
          annualSalary: null,
          employerMatchRate: null,
          employerMatchCapRate: null,
          salaryColaRate: 0,
          returnMean,
          withdrawalTaxRate,
          earlyWithdrawalPenaltyUntilAge,
          withdrawalOrder: account.withdrawalOrder,
          isTaxDeferred: account.taxTreatment === "tax-deferred",
          taxTreatment: account.taxTreatment,
        },
      ]
    }

    return [
      {
        id: account.id,
        name: account.name,
        balance,
        accessAge,
        sepp,
        rmd: account.type === "traditional-401k" || account.type === "traditional-ira" ? rmd : null,
        annualContribution: annualContributions.get(account.id) ?? 0,
        costBasis: costBasisOf(account, balance),
        contributionIncreaseRate: account.contributionIncreaseRate,
        contributionIncreaseAmount: account.contributionIncreaseAmount,
        annualSalary: account.annualSalary,
        employerMatchRate: account.employerMatchRate,
        employerMatchCapRate: account.employerMatchCapRate,
        salaryColaRate: account.salaryColaRate ?? 0,
        returnMean,
        withdrawalTaxRate,
        earlyWithdrawalPenaltyUntilAge,
        withdrawalOrder: account.withdrawalOrder,
        isTaxDeferred: account.taxTreatment === "tax-deferred",
          taxTreatment: account.taxTreatment,
      },
    ]
  })
}

