import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const userDataDir = path.resolve(__dirname, "allocine-imdb-profile");

const ALLOCINE_URL = "https://mon.allocine.fr/mes-films/vus/";
const OUTPUT_JSON = path.resolve(__dirname, "allocine-ratings.json");

const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  channel: "chrome"
});

const page = context.pages()[0] ?? await context.newPage();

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

async function clickFirstVisible(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.count()) {
      try {
        await locator.waitFor({ state: "visible", timeout: 2500 });
        await locator.click();
        return true;
      } catch {
        // try next selector
      }
    }
  }
  return false;
}

async function acceptCookiesIfPresent(page) {
  await clickFirstVisible(page, [
    'button:has-text("J’accepte")',
    'button:has-text("J\'accepte")',
    'button:has-text("Accepter")',
    'button:has-text("Tout accepter")',
    'button:has-text("Accept")'
  ]);
}

async function expandAllAllocineMovies(page) {
  let clicks = 0;
  let stagnantPasses = 0;

  const getLoadMoreButton = () =>
    page
      .locator([
        ".load-more-button",
        'button:has-text("Voir plus")',
        'button:has-text("Charger")',
        'a:has-text("Voir plus")',
        '[data-testid*="load-more"]',
      ].join(","))
      .first();

  const tryClickLoadMore = async (button) => {
    try {
      await button.scrollIntoViewIfNeeded();
      await button.click({ timeout: 3000 });
      return true;
    } catch {
      try {
        await button.evaluate((el) => el.click());
        return true;
      } catch {
        return false;
      }
    }
  };

  while (true) {
    // Some pages only render or enable the pagination control after scrolling.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(400);

    const cards = page.locator(".card-userspace");
    const before = await cards.count();
    const loadMoreButton = getLoadMoreButton();
    const hasButton = (await loadMoreButton.count()) > 0;

    if (!hasButton) {
      // Handle infinite scroll pages where no explicit button exists.
      await page.waitForTimeout(700);
      const afterScroll = await cards.count();
      if (afterScroll > before) {
        stagnantPasses = 0;
        continue;
      }

      stagnantPasses += 1;
      if (stagnantPasses >= 3) {
        console.log("No load-more control and no new cards after scroll attempts.");
        break;
      }
      continue;
    }

    try {
      await loadMoreButton.waitFor({ state: "visible", timeout: 2000 });
    } catch {
      // Button exists but is not currently visible; retry after next scroll.
      stagnantPasses += 1;
      if (stagnantPasses >= 3) break;
      continue;
    }

    const clicked = await tryClickLoadMore(loadMoreButton);
    if (!clicked) {
      stagnantPasses += 1;
      if (stagnantPasses >= 3) {
        console.log("Load-more button found but not clickable after retries.");
        break;
      }
      continue;
    }

    clicks += 1;
    stagnantPasses = 0;

    // Wait for at least one new card (fast path), fallback to short timeout.
    await Promise.race([
      page.waitForFunction(
        (prev) => document.querySelectorAll(".card-userspace").length > prev,
        before,
        { timeout: 4000 }
      ).catch(() => null),
      page.waitForTimeout(800)
    ]);

    const after = await cards.count();
    console.log(`Load-more click #${clicks}: cards ${before} -> ${after}`);

    if (after <= before) {
      stagnantPasses += 1;
      if (stagnantPasses >= 2) {
        console.log("No new cards after clicking load-more; stopping pagination.");
        break;
      }
    }
  }

  return clicks;
}

async function extractAllocineRatings(page) {
  const cards = page.locator(".card-userspace");
  const total = await cards.count();
  const items = [];

  for (let i = 0; i < total; i++) {
    const card = cards.nth(i);

    const titleRaw = await card.locator(".meta-title-link").first().textContent().catch(() => "");
    const title = (titleRaw ?? "").trim().replace(/\s+/g, " ");

    // const href = await card.locator(".meta-title-link").first().getAttribute("href").catch(() => null);
    // const url = href ? new URL(href, ALLOCINE_URL).toString() : null;

    const stars = await card.locator(".user-rating .rating-star.active").count();
    const ratingOutOf10 = stars;

    items.push({
      index: i + 1,
      title,
      ratingOutOf10
    });
  }

  return items;
}

console.log("Opening Allocine ratings page...");
console.log('... waitUntil networkidle')
await page.goto(ALLOCINE_URL, { waitUntil: "domcontentloaded" });
await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {
  console.log("networkidle > 3s, continuing...");
});
await acceptCookiesIfPresent(page);

// Check if the user is connected, check the presence of a div with text "Mes notes"
const isConnected = await page.locator('div:has-text("Mes notes")').count() > 0;
if (!isConnected) {
  console.log("FIRST TIME: Not connected to Allocine. Please log in manually, you have 30 seconds.");
  await page.waitForTimeout(30000);
} else {
  console.log("Connected to Allocine.");
}

const initialCards = await page.locator(".card-userspace").count();
console.log(`Initial cards detected: ${initialCards}`);

const loadMoreClicks = await expandAllAllocineMovies(page);
console.log(`Load more clicked ${loadMoreClicks} time(s).`);

const ratings = await extractAllocineRatings(page);

const payload = {
  exportedAt: new Date().toISOString(),
  source: ALLOCINE_URL,
  total: ratings.length,
  ratings
};

await writeFile(OUTPUT_JSON, JSON.stringify(payload, null, 2), "utf8");
console.log(`Export complete: ${OUTPUT_JSON}`);
console.log(`Movies exported: ${ratings.length}`);

await closeContextSafely();