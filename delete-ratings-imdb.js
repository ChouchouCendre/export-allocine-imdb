import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const userDataDir = path.resolve(__dirname, "imdb-profile");

const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  channel: "chrome"
});

const page = context.pages()[0] ?? await context.newPage();

const RATINGS_URL = "https://www.imdb.com/list/ratings/";

async function clickFirstVisible(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    
    if (await locator.count()) {
      try {
        await locator.waitFor({ state: "visible", timeout: 3000 });
        await locator.click();
        return true;
      } catch {
        // try next selector
      }
    }
  }
  
  return false;
}

async function getFirstRatedTitleUrl(page) {
  const links = await page
  .locator('a[href^="/title/tt"]')
  .evaluateAll((elements) => {
    const urls = [];
    
    for (const element of elements) {
      const href = element.getAttribute("href");
      if (!href) continue;
      
      const match = href.match(/\/title\/tt\d+\//);
      if (!match) continue;
      
      const absoluteUrl = `https://www.imdb.com${match[0]}`;
      if (!urls.includes(absoluteUrl)) {
        urls.push(absoluteUrl);
      }
    }
    
    return urls;
  });
  
  return links[0] ?? null;
}

let isClosing = false;
async function closeContextSafely() {
  if (isClosing) return;
  isClosing = true;
  try {
    await context.close();
  } catch {
    // ignore close errors
  }
}

process.on("SIGINT", async () => {
  await closeContextSafely();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await closeContextSafely();
  process.exit(0);
});

console.log("Opening IMDb. If needed, log in once in this window.");
await page.goto(RATINGS_URL, { waitUntil: "domcontentloaded" });

// Give time for first-time manual login only if needed.
// On subsequent runs, the persistent profile should restore session.
// await page.waitForTimeout(30000);

while (true) {
  console.log('===================== OPEN RATINGS PAGE')
  await page.goto(RATINGS_URL, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle");
  
  const movieLinks = page.locator('ul.ipc-metadata-list .ipc-title-link-wrapper');
  console.log('movieLinks', movieLinks);
  
  const onlyFirst = movieLinks.first();
  console.log('onlyFirst', onlyFirst);
  // await onlyFirst.click();
  // const firstTitleUrl = await onlyFirst.locator('a').first().getAttribute('href');
  const firstTitleHref = await onlyFirst.getAttribute("href");
  const firstTitleUrl = firstTitleHref
  ? new URL(firstTitleHref, "https://www.imdb.com").toString()
  : null;
  
  console.log(`firstTitleHref: ${firstTitleHref}`);
  
  if (!firstTitleUrl) {
    console.log("ERROR : No rated titles found, or you are not logged in.");
    break;
  }
  
  console.log(`Opening: ${firstTitleUrl}`);
  await page.goto(firstTitleUrl, { waitUntil: "domcontentloaded" });
  // await page.waitForLoadState("networkidle");
  
  const openedRatingDialog = await clickFirstVisible(page, [
    'button[aria-label*="Your rating is"]',
    'button[aria-label*="Rate"]',
    'button:has-text("Rate")',
    '[data-testid="hero-rating-bar__user-rating"] button',
    '[data-testid="rating-button__user-rating"]'
  ]);
  
  if (!openedRatingDialog) {
    console.log(`ERROR : Could not open rating control for ${firstTitleUrl}`);
    break;
  }

  console.log('... await 100ms')
  
  await page.waitForTimeout(100);
  
  const removed = await clickFirstVisible(page, [
    'button[aria-label*="Remove rating"]',
    'button:has-text("Remove rating")',
    "text=Remove rating",
    'button:has-text("Remove")',
    '.ipc-rating-prompt__secondary-button',
  ]);

  console.log(`removed: ${removed}`);
  
  if (!removed) {
    console.log(`ERROR : Could not remove rating for ${firstTitleUrl}`);
    break;
  }
  
  console.log("Rating successfully removed!");
  console.log('... await 100ms')
  await page.waitForTimeout(100);
}

await closeContextSafely();