#!/usr/bin/env node
/** Offline checks of the weather archive reader: an unfinished day is never cached, never
 *  replaces a finished one, and is never reported as finished. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveDayIsComplete, CORE_HOURLY_VARIABLES, loadArchiveDay } from './lib/open-meteo-archive.mjs';

const work = mkdtempSync(join(tmpdir(), 'open-meteo-archive-test-'));
let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}\n      ${error.message}`);
    process.exitCode = 1;
  }
};
const day = ({ ok = true, hours = 24, nullFrom = null, tag = 'a' } = {}) => ({
  tag,
  responseStatus: ok ? 200 : 400,
  responseOk: ok,
  response: ok
    ? {
        hourly: {
          time: Array.from({ length: hours }, (_, h) => `2027-03-07T${String(h).padStart(2, '0')}:00`),
          ...Object.fromEntries(CORE_HOURLY_VARIABLES.map((key) => [key, Array.from({ length: hours }, (_, h) => (nullFrom !== null && h >= nullFrom ? null : 0))]))
        }
      }
    : { error: true, reason: "Parameter 'end_date' is out of allowed range" }
});
const load = (name, response, { refresh = false, cached = null } = {}) => {
  const path = join(work, `${name}.json`);
  if (cached) writeFileSync(path, JSON.stringify(cached));
  const report = { cacheHits: 0, fetched: 0, notReady: 0 };
  let requests = 0;
  return loadArchiveDay({ cachePaths: [path], writePath: path, refresh, report, request: async () => { requests += 1; return response; } })
    .then((result) => ({ ...result, report, requests, path, onDisk: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null }));
};

await check('a full day is finished; an error, a null hour and a short day are not', () => {
  assert.equal(archiveDayIsComplete(day()), true);
  assert.equal(archiveDayIsComplete(day({ hours: 23 })), true, 'the day the clocks go forward');
  assert.equal(archiveDayIsComplete(day({ ok: false })), false);
  assert.equal(archiveDayIsComplete(day({ nullFrom: 0 })), false);
  assert.equal(archiveDayIsComplete(day({ nullFrom: 23 })), false);
  assert.equal(archiveDayIsComplete(day({ hours: 12 })), false);
  assert.equal(archiveDayIsComplete(null), false);
});
await check('a finished day is cached and not asked for again', async () => {
  const first = await load('finished', day());
  assert.equal(first.complete, true);
  assert.equal(first.onDisk.tag, 'a');
  const again = await load('finished', day({ tag: 'b' }));
  assert.equal(again.requests, 0);
  assert.equal(again.payload.tag, 'a');
  assert.equal(again.report.cacheHits, 1);
});
for (const [name, response] of [['error', day({ ok: false })], ['nulls', day({ nullFrom: 0 })], ['partial', day({ nullFrom: 14 })]]) {
  await check(`an unfinished day (${name}) is not cached and is reported as not ready`, async () => {
    const result = await load(`unfinished-${name}`, response);
    assert.equal(result.complete, false);
    assert.equal(result.rawPath, null);
    assert.equal(result.onDisk, null);
    assert.equal(result.report.notReady, 1);
  });
}
await check('an unfinished copy already cached is asked for again and replaced', async () => {
  const result = await load('early', day({ tag: 'late' }), { cached: day({ nullFrom: 14, tag: 'early' }) });
  assert.equal(result.requests, 1);
  assert.equal(result.complete, true);
  assert.equal(result.onDisk.tag, 'late');
});
await check('a refresh that comes back unfinished keeps the finished copy', async () => {
  for (const response of [day({ ok: false }), day({ nullFrom: 3 })]) {
    const result = await load('keep', response, { refresh: true, cached: day({ tag: 'good' }) });
    assert.equal(result.complete, true);
    assert.equal(result.payload.tag, 'good');
    assert.equal(result.onDisk.tag, 'good');
    assert.equal(result.report.notReady, 0);
  }
});

rmSync(work, { recursive: true, force: true });
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}.`);
