/** Pausing and playing the Tracks replay never moves the track, and neither does any flag (December 6: at IMS 2026's
 * red flag a pause moved the track up 17.75 px at 1920x1080). The replay bar's middle block, the replay and its
 * provenance, takes the width its neighbours leave, and went onto one row or two by its own words ("replayed at 1x"
 * or "paused") and by theirs (the Pause or Play button, the flag, the lap, his place), so the bar changed height. On a
 * phone the flag and lap went onto two rows at "Race complete", moving the track 25 px at the checkered.
 *
 * Opens IMS 2026 race 1 (6756) at 1x on the green (4:15 PM), the yellow (4:21:40), the red (4:26:20) and after the
 * checkered (5:04), at 1920x1080 and on a 390x844 phone; at each, reads the track canvas's box playing, paused and
 * playing again. The canvas must take one box per width across all of them, and the page must not be wider than the
 * view. Headless, against a built app served with the replay feeds (from the private overlay):
 *   npm run build && BRYCECAST_REPLAY=1 node scripts/api-server.mjs --static=dist
 *   npm run qa:replay-pause -- [--base=http://127.0.0.1:8787] [--out=artifacts/replay-pause] [--chrome=<browser binary>]
 * or the dev server on another port, proxying to that API (on 5173 the app reads no API, src/data/api.ts):
 *   BRYCECAST_API_PROXY=http://127.0.0.1:8787 npx vite --host 127.0.0.1 --port 5174   (then --base=http://127.0.0.1:5174)
 * Exits 1 when the canvas moves or changes size, the page overflows, or a moment never shows its flag.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const arg = (name, fallback) => {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? found.split('=').slice(1).join('=') : fallback;
};

const base = arg('base', 'http://127.0.0.1:8787');
const outDir = arg('out', 'artifacts/replay-pause');
const chrome = arg('chrome', process.env.BRYCECAST_CHROME ?? '');
const session = 'session_indy_nxt_2026_6756';
const urlAt = (iso) =>
  `${base}/tracks?venue=track_indianapolis_motor_speedway_road_course&visit=${session}&replay=${session}&from=${session}&t0=${encodeURIComponent(iso)}&speed=1`;
// the feed's flags in IMS 2026 race 1: yellow 4:21:29 PM, red 4:26:17, yellow 4:31:43, green 4:42:48, checkered 5:03:39
const MOMENTS = [
  { name: 'green', at: '2026-05-08T20:15:00.000Z', flag: /^Green flag/ },
  { name: 'yellow', at: '2026-05-08T20:21:40.000Z', flag: /^Yellow flag/ },
  { name: 'red', at: '2026-05-08T20:26:20.000Z', flag: /^Red flag/ },
  { name: 'finished', at: '2026-05-08T21:04:00.000Z', flag: /^Race complete/ }
];
const VIEWPORTS = [
  { name: 'desktop', width: 1920, height: 1080 },
  // a phone as a phone is: touch, no hover (the race bar's key hint is for a mouse and keyboard only)
  { name: 'phone', width: 390, height: 844, isMobile: true, hasTouch: true }
];
// layout boxes are fractional; anything under a quarter pixel is rounding
const TOLERANCE_PX = 0.25;

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({
  ...(chrome ? { executablePath: chrome } : { channel: 'chrome' }),
  headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--hide-scrollbars', '--mute-audio']
});

const report = { session, readings: [], faults: [], stills: [] };
const fault = (text) => {
  report.faults.push(text);
  console.log(`FAULT ${text}`);
};

// the boxes in page coordinates: the canvas, and what stands above it
const read = (page) =>
  page.evaluate(() => {
    const words = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const box = (el) => {
      const r = el?.getBoundingClientRect();
      return r ? { top: +(r.top + window.scrollY).toFixed(2), left: +r.left.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) } : null;
    };
    const q = (s) => document.querySelector(s);
    const canvas = [...document.querySelectorAll('[data-tracks-replay] canvas')].sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
    return {
      paused: q('[data-replay-paused]')?.dataset.replayPaused ?? null,
      flag: words(q('[data-tracks-replay] .live-now__flag')?.textContent),
      lap: words(q('[data-tracks-replay] .live-now__lap')?.textContent),
      place: words(q('[data-tracks-replay-place]')?.textContent),
      where: words(q('.replay-bar__where')?.textContent),
      canvas: box(canvas),
      bar: box(q('[data-tracks-replay] .replay-bar')),
      lead: box(q('[data-tracks-replay] .replay-bar__lead')),
      id: box(q('[data-tracks-replay] .replay-bar__id')),
      controls: box(q('[data-tracks-replay] .replay-bar__controls')),
      raceBar: box(q('[data-tracks-replay] .race-bar')),
      raceHead: box(q('[data-tracks-replay] .race-bar__head')),
      readout: words(q('[data-tracks-replay] [data-race-bar-readout]')?.textContent),
      weather: box(q('[data-tracks-replay] [data-replay-weather]')),
      pageWidth: document.documentElement.scrollWidth
    };
  });

const same = (a, b) => a && b && ['top', 'left', 'width', 'height'].every((key) => Math.abs(a[key] - b[key]) <= TOLERANCE_PX);
// a click with the mouse; a tap on the phone (a mouse click there turns the page's hover rules on)
const togglePause = async (page, paused, touch) => {
  await (touch ? page.tap('[data-replay-pause]') : page.click('[data-replay-pause]'));
  await page.waitForFunction((want) => document.querySelector('[data-replay-paused]')?.dataset.replayPaused === want, paused ? 'true' : 'false', { timeout: 5_000 });
  // a frame for the moment, his place and the bar's words land within a second or two
  await page.waitForTimeout(1_500);
};

try {
  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 1,
      isMobile: viewport.isMobile ?? false,
      hasTouch: viewport.hasTouch ?? false,
      colorScheme: 'light',
      locale: 'en-US',
      timezoneId: 'America/Indiana/Indianapolis'
    });
    let first = null;
    for (const moment of MOMENTS) {
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));
      const stage = `${viewport.name}-${moment.name}`;
      try {
        await page.goto(urlAt(moment.at), { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-race-bar-lap]', { timeout: 90_000 });
        await page
          .waitForFunction(
            (source) => new RegExp(source).test((document.querySelector('[data-tracks-replay] .live-now__flag')?.textContent || '').trim()),
            moment.flag.source,
            { timeout: 30_000 }
          )
          .catch(() => null);
        await page.waitForTimeout(3_000);
        const playing = await read(page);
        if (!moment.flag.test(playing.flag)) fault(`${stage}: the header reads "${playing.flag}", not ${moment.flag}`);
        await togglePause(page, true, viewport.hasTouch);
        const paused = await read(page);
        await togglePause(page, false, viewport.hasTouch);
        const again = await read(page);
        // the still, paused again after the readings (a full-page capture resets the phone's emulation): the bar at
        // the top of the view, the track's top edge below it
        await togglePause(page, true, viewport.hasTouch);
        await page.evaluate((y) => window.scrollTo(0, y), paused.bar ? Math.max(0, paused.bar.top - 24) : 0);
        await page.waitForTimeout(300);
        const file = path.join(outDir, `${stage}-paused.png`);
        await page.screenshot({ path: file });
        report.stills.push(file);
        for (const [state, r] of [['playing', playing], ['paused', paused], ['playing again', again]]) {
          report.readings.push({ stage, state, ...r });
          console.log(`${stage} ${state}: canvas ${JSON.stringify(r.canvas)} bar ${r.bar?.height} id ${r.id?.height}x${r.id?.width} | ${r.flag} | ${r.lap} | ${r.place || '(no place)'} | ${r.where}`);
          if (r.pageWidth > viewport.width) fault(`${stage} ${state}: the page is ${r.pageWidth} px wide in a ${viewport.width} px viewport`);
          if (!r.canvas) {
            fault(`${stage} ${state}: no track canvas`);
            continue;
          }
          first ??= { stage, state, canvas: r.canvas };
          if (!same(r.canvas, first.canvas)) {
            fault(`${stage} ${state}: the canvas is at ${JSON.stringify(r.canvas)}, not ${JSON.stringify(first.canvas)} (${first.stage} ${first.state}); bar ${r.bar?.height} px`);
          }
        }
        if (pageErrors.length) fault(`${stage}: page errors ${JSON.stringify(pageErrors)}`);
      } finally {
        await page.close();
      }
    }
    await context.close();
  }
} finally {
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 1));
  await browser.close();
}
console.log(`${report.faults.length ? 'FAIL' : 'PASS'}: ${report.readings.length} readings, ${report.faults.length} faults; ${path.join(outDir, 'report.json')}`);
process.exit(report.faults.length ? 1 : 0);
