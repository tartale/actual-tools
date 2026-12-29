---
name: yearly-irs-figures-update
description: How to refresh the IRS/HHS reference files each year -- irs.gov and aspe.hhs.gov are allowed through the sandbox firewall for this
metadata:
  type: project
---

`irs-limits.json`, `federal-tax-brackets.json` and `federal-poverty-guidelines.json` were last
refreshed 2026-12-29, for 2027 (#107). The user keeps `www.irs.gov` and `aspe.hhs.gov` reachable from
the sandbox for these updates (confirmed 2026-12-29); most other outside sites are blocked.

**Why:** search summaries mix up filing statuses and years, so figures get checked against the IRS's
own text before being entered.

**How to apply:**
- Brackets and standard deduction: the early-November Rev. Proc. (2026-35 for 2027). The HTML Internal
  Revenue Bulletin (`irs.gov/irb/2026-48_irb`) reads with plain `curl`; no PDF tool is installed.
- 401(k)/IRA and the 415(c) limit: the November Notice (2026-66), in that same bulletin, plus its news release.
- HSA: the May Rev. Proc. (2026-24, in `irs.gov/irb/2026-25_irb`).
- ACA uses the PRIOR year's poverty guidelines, published in January at
  `aspe.hhs.gov/topics/poverty-economic-mobility/poverty-guidelines`. Use WebSearch to re-check whether
  the 400% cliff is still law.
- New figures change existing plans' numbers: measure before/after and get a go-ahead before merging,
  per [[has-external-users]].
