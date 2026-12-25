import { chromium } from "playwright"
import type { Browser } from "playwright"

// Function to launch the browser these tests drive, or return null where none is installed, so the
// caller can skip. PLAYWRIGHT_BROWSERS_PATH being set (./actual test does, on the sandbox image) or
// CI means one is supposed to be there, so a failure throws instead of quietly dropping coverage.
export async function launchBrowser(): Promise<Browser | null> {
  try {
    return await chromium.launch({
      // style.css imports Google Fonts. On a network that drops those requests the page never
      // reaches "load", so fail them immediately everywhere rather than depend on the network.
      args: ["--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND"],
    })
  } catch (error) {
    if (process.env["CI"] || process.env["PLAYWRIGHT_BROWSERS_PATH"]) {
      throw new Error("Browser tests can't launch Chromium. If the revision is missing, package-lock.json's Playwright doesn't match the installed browsers.", { cause: error })
    }
    console.warn("Playwright browsers unavailable; skipping the browser-driven tests.")
    return null
  }
}
