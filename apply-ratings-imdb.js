import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const userDataDir = path.resolve(__dirname, "allocine-imdb-profile");

const IMDB_HOME_URL = "https://www.imdb.com/fr/";
const IMDB_SEARCH_URL = "https://www.imdb.com/fr/find/?q=";
const INPUT_JSON = path.resolve(__dirname, "allocine-ratings.json");
const PROGRESS_JSON = path.resolve(__dirname, "imdb-apply-progress.json");

const SAVE_EVERY = 10;

const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  channel: "chrome"
});

const page = context.pages()[0] ?? await context.newPage();

page.setDefaultTimeout(6000);
page.setDefaultNavigationTimeout(10000);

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
        await locator.waitFor({ state: "visible", timeout: 1800 });
        await locator.click({ timeout: 1800 });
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

async function readAllocineRatingsFromFile() {
  const raw = await readFile(INPUT_JSON, "utf8");
  const parsed = JSON.parse(raw);
  
  const source = Array.isArray(parsed?.ratings) ? parsed.ratings : Array.isArray(parsed) ? parsed : [];
  
  const normalized = source
  .map((item) => {
    const title = String(item?.title ?? "").trim().replace(/\s+/g, " ");
    const ratingOutOf10 = Number(item?.ratingOutOf10);
    return { title, ratingOutOf10 };
  })
  .filter((item) => item.title.length > 0 && Number.isFinite(item.ratingOutOf10) && item.ratingOutOf10 >= 1 && item.ratingOutOf10 <= 10);
  
  // Keep first occurrence only.
  const seen = new Set();
  return normalized.filter((item) => {
    const key = item.title.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function openFirstIMDbSearchResult(page, title) {
  const searchUrl = IMDB_SEARCH_URL + encodeURIComponent(title);
  await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
  
  const firstResult = page.locator('a[href*="/title/tt"]').first();
  await firstResult.waitFor({ state: "visible", timeout: 5000 });
  
  const href = await firstResult.getAttribute("href");
  if (!href) {
    throw new Error("No href found on first IMDb result");
  }
  
  const targetUrl = new URL(href, "https://www.imdb.com").toString();
  
  try {
    await Promise.all([
      page.waitForURL(/\/title\/tt\d+\//, { waitUntil: "domcontentloaded", timeout: 5000 }),
      firstResult.click({ timeout: 2500 }),
    ]);
  } catch {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  }
  
  if (!/\/title\/tt\d+\//.test(page.url())) {
    throw new Error(`Did not reach IMDb title page from search: ${page.url()}`);
  }
}

async function hasExistingIMDbRating(page, expectedRating) {
  const score = page.locator('[data-testid="hero-rating-bar__user-rating__score"]').first();
  if ((await score.count()) === 0) {
    return { hasRating: false, isSame: false, currentRating: null };
  }
  
  const text = ((await score.textContent()) ?? "").trim();
  const match = text.match(/(\d+(?:[.,]\d+)?)/);
  if (!match) {
    return { hasRating: true, isSame: false, currentRating: null };
  }
  
  const currentRating = Number(match[1].replace(",", "."));
  const expected = Number(expectedRating);
  const isSame = Number.isFinite(currentRating) && Number.isFinite(expected)
  ? Math.round(currentRating) === Math.round(expected)
  : false;
  
  return { hasRating: true, isSame, currentRating };
}

async function openIMDbRatingDialog(page) {
  return clickFirstVisible(page, [
    '[data-testid="hero-rating-bar__user-rating"] button',
    '[data-testid="rating-button__user-rating"]',
    'button[aria-label*="Noter"]',
    'button[aria-label*="Rate"]',
    'button:has-text("Noter")',
    'button:has-text("Rate")',
  ]);
}

async function setIMDbRating(page, targetRating) {
  const rating = Math.max(1, Math.min(10, Math.round(Number(targetRating))));
  const dialog = page.locator('[role="dialog"]').last();
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  
  await page.locator('[data-testid="hero-media__slate"], .ipc-slate').evaluateAll((elements) => {
    for (const element of elements) {
      element.style.pointerEvents = "none";
    }
  }).catch(() => {});
  
  let starButton = dialog.getByRole("button", { name: new RegExp(`(Noter|Rate)\\s*${rating}$`, "i") }).first();
  if ((await starButton.count()) === 0) {
    const starButtons = dialog.locator(".ipc-starbar__rating button");
    const count = await starButtons.count();
    if (count < rating) return false;
    starButton = starButtons.nth(rating - 1);
  }
  
  await starButton.scrollIntoViewIfNeeded();
  try {
    await starButton.click({ timeout: 2500 });
  } catch {
    await starButton.evaluate((el) => el.click());
  }
  
  const submitted = await clickFirstVisible(page, [
    ".ipc-rating-prompt__rate-button",
    'button:has-text("Noter")',
    'button:has-text("Rate")',
    'button:has-text("Submit")',
  ]);
  if (!submitted) return false;
  
  // No full reload: wait briefly then verify directly.
  await page.waitForTimeout(350);
  const verify = await hasExistingIMDbRating(page, rating);
  return verify.hasRating && verify.isSame;
}

async function saveProgress(progress) {
  await writeFile(PROGRESS_JSON, JSON.stringify(progress, null, 2), "utf8");
}

console.log("Opening IMDb...");
await page.goto(IMDB_HOME_URL, { waitUntil: "domcontentloaded" });
await acceptCookiesIfPresent(page);

// If not connected, wait for manual login.
console.log("Please log in manually, you have 30 seconds. If already logged in, ignore this message, waiting 30 seconds...");
await page.waitForTimeout(30000);

const ratings = await readAllocineRatingsFromFile();
console.log(`Loaded ${ratings.length} rating(s) from ${INPUT_JSON}`);

const progress = {
  startedAt: new Date().toISOString(),
  total: ratings.length,
  lastProcessedIndex: -1,
  applied: 0,
  skippedAlreadyRated: 0,
  skippedNoResult: 0,
  skippedNoDialog: 0,
  skippedApplyFailed: 0,
  failedUnhandled: 0,
  failures: [],
};

for (let i = 0; i < ratings.length; i++) {
  const { title, ratingOutOf10: rating } = ratings[i];
  console.log(`[${i + 1}/${ratings.length}] ${title} -> ${rating}/10`);
  
  try {
    try {
      await openFirstIMDbSearchResult(page, title);
    } catch (e) {
      progress.skippedNoResult += 1;
      console.log(`Skip: no IMDb result opened for "${title}"`);
      if ((i + 1) % SAVE_EVERY === 0) await saveProgress(progress);
      continue;
    }
    
    const status = await hasExistingIMDbRating(page, rating);
    if (status.hasRating && status.isSame) {
      progress.skippedAlreadyRated += 1;
      console.log(`Skip: already rated correctly (${status.currentRating}/10)`);
      if ((i + 1) % SAVE_EVERY === 0) await saveProgress(progress);
      continue;
    }
    
    if (status.hasRating && !status.isSame) {
      console.log(`Update needed: IMDb has ${status.currentRating}/10, expected ${rating}/10`);
    }
    
    const opened = await openIMDbRatingDialog(page);
    if (!opened) {
      progress.skippedNoDialog += 1;
      console.log(`Skip: rating dialog not found for "${title}"`);
      if ((i + 1) % SAVE_EVERY === 0) await saveProgress(progress);
      continue;
    }
    
    const applied = await setIMDbRating(page, rating);
    if (!applied) {
      progress.skippedApplyFailed += 1;
      console.log(`Skip: failed to apply ${rating}/10 for "${title}"`);
      if ((i + 1) % SAVE_EVERY === 0) await saveProgress(progress);
      continue;
    }
    
    progress.applied += 1;
    console.log(`Applied: ${title} -> ${rating}/10`);
  } catch (error) {
    progress.failedUnhandled += 1;
    progress.failures.push({
      index: i,
      title,
      message: error instanceof Error ? error.message : String(error),
    });
    console.log(`Error: unhandled failure for "${title}"`);
    await saveProgress(progress);
  } finally {
    progress.lastProcessedIndex = i;
    if ((i + 1) % SAVE_EVERY === 0) {
      await saveProgress(progress);
    }
  }
}

progress.finishedAt = new Date().toISOString();
await saveProgress(progress);
console.log(`Done. Applied=${progress.applied}, lastProcessedIndex=${progress.lastProcessedIndex}`);
console.log(`Progress file: ${PROGRESS_JSON}`);

await closeContextSafely();