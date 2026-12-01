// Regenerates the README screenshots from the demo rig (no hardware needed):
//   node docs/screenshots.js
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const { startPrisma } = require('../tests/e2e/helpers/prisma');

const OUT = path.join(__dirname, 'img');
const PAGES = [['scenes', 'szenen'], ['studio', 'studio'], ['devices', 'geraete'], ['schedule', 'automatik']];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const app = await startPrisma({ timeoutMs: 30000 });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await page.goto(app.url);
    await page.waitForSelector('[data-testid="ws-status"][data-state="live"]', { timeout: 15000 });
    await page.waitForTimeout(2500); // let the room light settle on the live LED colours
    for (const [nav, file] of PAGES) {
      await page.click(`[data-testid="nav-${nav}"]`);
      await page.waitForTimeout(1200);
      // live sensor texts show this PC's foreground app and media: replace them with neutral examples
      await page.evaluate(() => {
        const st = document.querySelector('#autoState');
        if (st) st.textContent = 'Leerlauf 2 s · Vordergrund: spiel.exe';
        for (const el of document.querySelectorAll('.telemetry .np')) el.textContent = 'Titel – Künstler';
        for (const el of document.querySelectorAll('.telemetry > span:not(.np)')) {
          if (/\.exe\b/i.test(el.textContent)) el.lastChild.textContent = ' spiel.exe';
        }
      });
      await page.screenshot({ path: path.join(OUT, `${file}.png`) });
      console.log('wrote', path.join('docs', 'img', `${file}.png`));
    }
  } finally {
    await browser.close();
    await app.stop();
  }
})().catch((e) => { console.error(e); process.exit(1); });
