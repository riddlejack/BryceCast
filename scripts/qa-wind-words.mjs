/** The wind arrow's words on the Tracks replay's 3D track (src/three/weather/weatherScene.js) read upright in
 * whatever view the camera is in: the opening view, a drag that turns the track 180 degrees, a 45-degree turn with a
 * zoom, and through the replay's wind-figure changes, each of which builds the arrow and its words again (before
 * the fix a rebuilt arrow was always laid for the opening view, so after a turn its words read upside down).
 *
 * Headless, against the dev server (the scene's headless hooks, window.__track3d, exist only there) and an API with
 * the replay feeds (from the private overlay):
 *   BRYCECAST_REPLAY=1 npm run serve:api
 *   npm run dev
 *   npm run qa:wind-words -- [--base=http://127.0.0.1:5173] [--out=artifacts/wind-words] [--chrome=<browser binary>]
 * Exits 1 when any reading of the words is not upright, or when the turned views never show them.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const arg = (name, fallback) => {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? found.split('=').slice(1).join('=') : fallback;
};

const base = arg('base', 'http://127.0.0.1:5173');
const outDir = arg('out', 'artifacts/wind-words');
const chrome = arg('chrome', process.env.BRYCECAST_CHROME ?? '');
// INDY NXT race 1 at the Indianapolis road course (May 8, 2026): its wind figure changes minute by minute
const session = 'session_indy_nxt_2026_6756';
const url = `${base}/tracks?venue=track_indianapolis_motor_speedway_road_course&visit=${session}&replay=${session}&from=${session}&t0=2026-05-08T20%3A18%3A12.000Z&speed=32`;
// the turned view plays to this minute of the venue's clock plus 40 s (4:22:40 PM), the 45-degree one to 4:26 PM
const TURNED_UNTIL = '4:22 PM', TURNED_EXTRA_MS = 40_000 / 32, ZOOMED_UNTIL = '4:26 PM';
// upright on screen (weatherScene.js upright()): the baseline within 2 degrees of level, the letters within 4 of upright
const TILT = 2, LEAN = 4;

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({
  ...(chrome ? { executablePath: chrome } : { channel: 'chrome' }),
  headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--hide-scrollbars', '--mute-audio']
});
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'en-US', timezoneId: 'America/Indiana/Indianapolis'
});
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));

const wait = (ms) => page.waitForTimeout(ms);
const read = () => page.evaluate(() => {
  const words = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const scene = window.__track3d;
  const info = scene?.weatherInfo?.() ?? null;
  const stats = scene?.stats?.() ?? null;
  return {
    clock: words(document.querySelector('[data-replay-weather] .replay-weather__now')?.innerText).match(/^\d{1,2}:\d\d [AP]M/)?.[0] ?? null,
    paused: document.querySelector('[data-replay-paused]')?.dataset.replayPaused ?? null,
    marker: info?.marker ?? null,
    words: info?.words ?? null,
    pose: stats?.pose ? { azim: Math.round(stats.pose.azim * 10) / 10, elev: Math.round(stats.pose.elev * 10) / 10, D: Math.round(stats.pose.D) } : null,
    atHome: stats?.atHome ?? null
  };
});
const canvasBox = () => page.evaluate(() => {
  const canvas = [...document.querySelectorAll('[data-tracks-replay] canvas')].find((c) => c.getBoundingClientRect().width > 600);
  const r = canvas?.getBoundingClientRect();
  return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
});
const minuteOf = (clock) => {
  const m = clock?.match(/^(\d{1,2}):(\d\d) ([AP]M)$/);
  return m ? ((Number(m[1]) % 12) + (m[3] === 'PM' ? 12 : 0)) * 60 + Number(m[2]) : null;
};
const upright = (w) => Math.abs(w.tilt) <= TILT && Math.abs(w.lean) <= LEAN;
const shot = async (name) => {
  const box = await canvasBox();
  const file = path.join(outDir, `${name}.png`);
  await page.screenshot({ path: file, clip: box ? { x: box.x, y: box.y, width: box.w, height: box.h } : undefined });
  return file;
};

const report = { url, checks: [], changes: [], faults: [], stills: [] };
const fault = (text) => { report.faults.push(text); console.log(`FAULT ${text}`); };
const check = (stage, r) => {
  const entry = { stage, clock: r.clock, pose: r.pose, words: r.words && { text: r.words.text, tilt: +r.words.tilt.toFixed(2), lean: +r.words.lean.toFixed(2) } };
  report.checks.push(entry);
  if (r.marker !== 'arrow') fault(`${stage}: no wind arrow (${r.marker})`);
  else if (r.words && !upright(r.words)) fault(`${stage}: "${r.words.text}" not upright (tilt ${r.words.tilt.toFixed(1)}, lean ${r.words.lean.toFixed(1)})`);
  console.log(`${stage}: ${JSON.stringify(entry)}`);
  return r;
};

// the mouse drags the model as a visitor does (trackScene.js: azimuth -dx * 180 / max(480, width), elevation +dy * 0.22),
// in two strokes inside the canvas so the pointer never leaves it
const drag = async (turnDeg, tiltDeg) => {
  const box = await canvasBox();
  const dx = (-turnDeg * Math.max(480, box.w)) / 180, dy = tiltDeg / 0.22;
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  for (let k = 0; k < 2; k++) {
    await page.mouse.move(cx - dx / 4, cy - dy / 4);
    await page.mouse.down();
    await page.mouse.move(cx + dx / 4, cy + dy / 4, { steps: 24 });
    await page.mouse.up();
    await wait(60);
  }
  await page.mouse.move(cx, cy);
};
const settle = () => wait(900);   // trackScene.js calls settled() 450 ms after the last change
const togglePlay = async () => { await page.click('[data-replay-pause]'); await wait(150); };

// play until the venue's clock passes a minute (plus extra), reading the words every 100 ms; each change of the
// wind's figure gets a still before and after it
const playThrough = async (stage, untilClock, extraMs) => {
  await togglePlay();
  const until = minuteOf(untilClock);
  let last = await read(), lastShot = await page.screenshot({ type: 'jpeg', quality: 85, clip: await canvasBox().then((b) => ({ x: b.x, y: b.y, width: b.w, height: b.h })) });
  let reached = null, shown = 0, hidden = 0, n = 0;
  for (const started = Date.now(); Date.now() - started < 60_000;) {
    await wait(100);
    const r = await read();
    n++;
    if (r.words) shown++; else hidden++;
    if (r.words && !upright(r.words)) fault(`${stage} at ${r.clock}: "${r.words.text}" not upright (tilt ${r.words.tilt.toFixed(1)}, lean ${r.words.lean.toFixed(1)})`);
    if (r.marker !== 'arrow') fault(`${stage} at ${r.clock}: no wind arrow (${r.marker})`);
    const before = last.words?.text ?? null, after = r.words?.text ?? null;
    if (before !== after) {
      const i = report.changes.length + 1;
      const beforeFile = path.join(outDir, `${stage}-change${i}-before.jpg`);
      await writeFile(beforeFile, lastShot);
      const afterFile = await shot(`${stage}-change${i}-after`);
      report.changes.push({ stage, clock: r.clock, before, after, beforeWords: last.words, afterWords: r.words, stills: [beforeFile, afterFile] });
      console.log(`${stage} change ${i} at ${r.clock}: "${before}" -> "${after}" ${JSON.stringify(r.words)}`);
    }
    last = r;
    const box = await canvasBox();
    lastShot = await page.screenshot({ type: 'jpeg', quality: 85, clip: { x: box.x, y: box.y, width: box.w, height: box.h } });
    const minute = minuteOf(r.clock);
    if (minute !== null && minute >= until && reached === null) reached = Date.now();
    if (reached !== null && Date.now() - reached >= extraMs) break;
  }
  await togglePlay();
  const end = await read();
  console.log(`${stage}: played to ${end.clock}, ${n} readings, words shown ${shown}, hidden ${hidden}`);
  if (reached === null) fault(`${stage}: the replay never reached ${untilClock}`);
  if (shown === 0) fault(`${stage}: the words never showed`);
  return end;
};

try {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('[data-replay-paused]')?.dataset.replayPaused === 'false', null, { timeout: 90_000 });
  await togglePlay();   // held while the stage is set
  await page.evaluate(() => { const e = document.querySelector('[data-tracks-replay]'); window.scrollBy(0, e.getBoundingClientRect().top - 16); });
  await page.waitForFunction(() => window.__track3d?.weatherInfo?.()?.words, null, { timeout: 60_000 });
  await wait(600);

  // (a) the opening view
  check('home', await read());
  report.stills.push(await shot('a-home'));

  // (b) a drag turns the track 180 degrees, to azimuth 90 and elevation 30 (the film's view): upright after the camera
  // settles, and through the wind's figure changes to 4:22:40
  const home = (await read()).pose;
  await drag(((90 - home.azim + 540) % 360) - 180, 30 - home.elev);
  await settle();
  const turned = check('turned-180', await read());
  if (Math.abs(((turned.pose.azim - 90 + 540) % 360) - 180) > 1 || Math.abs(turned.pose.elev - 30) > 1) fault(`turned-180: the drag left the view at ${JSON.stringify(turned.pose)}`);
  if (!turned.words) fault('turned-180: no words after the turn');
  report.stills.push(await shot('b-turned-180-settled'));
  check('turned-180-played', await playThrough('b-turned-180', TURNED_UNTIL, TURNED_EXTRA_MS));
  report.stills.push(await shot('b-turned-180-end'));

  // (c) back to the opening view, turned 45 degrees and zoomed in (one wheel notch, the model grabbed)
  await page.click('.track3d__reset');
  await settle();
  check('home-again', await read());
  await drag(45, 0);
  const box = await canvasBox();
  await page.mouse.move(box.x + box.w * 0.55, box.y + box.h * 0.45);
  await page.mouse.wheel(0, -149);
  await settle();
  const zoomed = check('turned-45-zoomed', await read());
  if (!zoomed.words) fault('turned-45-zoomed: no words after the turn');
  report.stills.push(await shot('c-turned-45-zoomed-settled'));
  check('turned-45-zoomed-played', await playThrough('c-turned-45-zoomed', ZOOMED_UNTIL, 0));
  report.stills.push(await shot('c-turned-45-zoomed-end'));

  if (!report.changes.some((c) => c.stage === 'b-turned-180')) fault('b-turned-180: no wind-figure change was seen, so no rebuilt arrow was checked');
  if (!report.changes.some((c) => c.stage === 'c-turned-45-zoomed')) fault('c-turned-45-zoomed: no wind-figure change was seen');
} finally {
  report.pageErrors = pageErrors;
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 1));
  await browser.close();
}
console.log(`${report.faults.length ? 'FAIL' : 'PASS'}: ${report.checks.length} checks, ${report.changes.length} wind-figure changes, ${report.faults.length} faults; ${path.join(outDir, 'report.json')}`);
process.exit(report.faults.length ? 1 : 0);
