import { describe, expect, it } from "vitest"

import { rmdScheduleFor, rmdStartAge } from "./fire-rmd.ts"
import { loadIrsLifeExpectancy } from "./irs-life-expectancy.ts"

describe("rmdStartAge", () => {
  it("follows the birth year", () => {
    expect([1950, 1951, 1959, 1960, 1976].map(rmdStartAge)).toEqual([72, 73, 73, 75, 75])
  })
})

describe("rmdScheduleFor", () => {
  it("divides the balance by the real Uniform Lifetime table's factor for the age", () => {
    const schedule = rmdScheduleFor(1976, loadIrsLifeExpectancy())
    expect(schedule?.startAge).toBe(75)
    // Pub. 590-B, Table III: 24.6 at 75, 16.0 at 85, 6.4 at 100, 2.0 at 120 and over.
    expect([75, 85, 100, 120, 125].map((age) => schedule?.amount(1_000_000_00, age))).toEqual([4065041, 6250000, 15625000, 50000000, 50000000])
  })

  it("is null without a birth year or the table", () => {
    expect(rmdScheduleFor(null, loadIrsLifeExpectancy())).toBeNull()
    expect(rmdScheduleFor(1976, null)).toBeNull()
    expect(rmdScheduleFor(1976, { tableRevisionYear: 2022, source: "test", factorByAge: [36.2] })).toBeNull()
  })
})
