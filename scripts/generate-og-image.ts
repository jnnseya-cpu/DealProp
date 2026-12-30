/**
 * The Open Graph / Twitter share image, 1200×630.
 *
 * Rendered the same way as the PWA assets — Chromium through Playwright, from
 * the one brand source in `src/shared/brandMark.ts` — so the social card can
 * never drift from the icons and the app. The wordmark is drawn on a light
 * brand chip (its letters are near-black, designed for a light ground) sitting
 * on the app's own ink background, which is the same composition the installable
 * icon uses. Regenerate with `npm run og:assets`; never hand-edit `public/og.png`.
 */
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { LODE_LOGO_SVG, LODE_CHIP } from "../src/shared/brandMark";
import { PWA_COLOURS } from "../src/shared/pwa";

const OUT = path.join(process.cwd(), "public", "og.png");
const WIDTH = 1200;
const HEIGHT = 630;

const INK_400 = "#9ca3af";
const GOLD = PWA_COLOURS.accent; // #d4af37

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:${WIDTH}px;height:${HEIGHT}px}
  body{background:${PWA_COLOURS.background};position:relative;
    display:flex;flex-direction:column;align-items:center;justify-content:center;
    font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif}
  .eyebrow{position:absolute;top:64px;color:${GOLD};font-size:21px;
    letter-spacing:0.24em;text-transform:uppercase;font-weight:600}
  .chip{background:${LODE_CHIP};border-radius:30px;padding:46px 66px;display:flex}
  .chip svg{width:520px;height:auto;display:block}
  .tag{margin-top:46px;color:${INK_400};font-size:31px;letter-spacing:0.01em;
    text-align:center;max-width:920px;line-height:1.4}
  .rule{margin-top:36px;width:132px;height:5px;border-radius:3px;
    background:linear-gradient(90deg,${GOLD},rgba(212,175,55,0))}
</style></head><body>
  <div class="eyebrow">Property Deal OS</div>
  <div class="chip">${LODE_LOGO_SVG}</div>
  <div class="tag">Problems become deals. Deals find capital. Capital closes property.</div>
  <div class="rule"></div>
</body></html>`;

async function main(): Promise<void> {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? "/opt/pw-browsers/chromium",
    args: ["--no-sandbox", "--headless"],
  });
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "load" });
  const buffer = await page.screenshot({ type: "png" });
  await mkdir(path.dirname(OUT), { recursive: true });
  await writeFile(OUT, buffer);
  await browser.close();
  console.log(`og.png written (${(buffer.length / 1024).toFixed(0)} kB)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
