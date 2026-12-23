const { freshContext, openDemo, BASE } = require("./harness.cjs");
(async () => {
  const ctx = await freshContext();
  const { page } = ctx;
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector(".hostbar", { timeout: 10000 });
  await page.evaluate(() => { document.documentElement.dataset.chrome = "dark"; });
  await page.waitForTimeout(400);
  await page.click('.tab .tab-label:text-is("prod-1")').catch(() => {});
  await page.waitForTimeout(700);
  const path = require("node:path");
  const out = process.env.SHOT_OUT || path.resolve(__dirname, "../../.ux-shots/dark-session.png");
  require("node:fs").mkdirSync(path.dirname(out), { recursive: true });
  await page.screenshot({ path: out });
  await ctx.browser.close();
  console.log("done");
})().catch((e) => { console.error(e); process.exit(1); });
