import type { IrsLifeExpectancyTable } from "./irs-life-expectancy.ts"

// Required minimum distributions (IRC Sec. 401(a)(9)): from a set age, a slice of every traditional
// 401(k) and IRA has to come out each year whether or not it's needed.
export interface RmdSchedule {
  startAge: number
  // The year's distribution, from the balance the year opens with.
  amount: (balanceCents: number, age: number) => number
}

// Function to find the age distributions start at (SECURE 2.0 Act, Sec. 107). Its wording leaves 1959
// open to either 73 or 75; the IRS's proposed regulations settle on 73.
export function rmdStartAge(birthYear: number): number {
  if (birthYear >= 1960) return 75
  return birthYear >= 1951 ? 73 : 72
}

// Function to build the schedule for one person's own accounts. Null without a birth year or the
// Uniform Lifetime table.
export function rmdScheduleFor(birthYear: number | null, table: IrsLifeExpectancyTable | null): RmdSchedule | null {
  const uniform = table?.uniformLifetime
  if (birthYear == null || uniform == null) return null
  return {
    startAge: rmdStartAge(birthYear),
    amount: (balanceCents, age) => {
      const index = Math.max(0, Math.min(age - uniform.firstAge, uniform.factors.length - 1))
      return Math.round(balanceCents / (uniform.factors[index] as number))
    },
  }
}
