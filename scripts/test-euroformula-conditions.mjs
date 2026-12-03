#!/usr/bin/env node
/** Offline checks of the conditions line on the 2023 Euroformula results sheets. The lines are the sheets' own. */
import assert from 'node:assert/strict';
import { parseConditions, wetDryFromTrackStatus } from './lib/euroformula-conditions.mjs';

let passed = 0;
const check = (name, run) => {
  try {
    run();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`FAIL  ${name}\n      ${error.message}`);
  }
};

const spa = 'Published at:.......................                                          Track Temp: 41.1 °C             Air Temp:       22.7 °C   Humidity:       30 %       Track Status:        DRY';
const monza = 'Published at:.......................                                          Track Temp: 21.2 °C             Air Temp:       19.9 °C   Humidity:       66 %       Track Status:        WET';

check('the degree sign the sheets print is read', () => {
  assert.deepEqual(parseConditions(spa), { trackTempC: 41.1, airTempC: 22.7, humidityPct: 30, trackStatus: 'dry' });
  assert.deepEqual(parseConditions(`heading\n${monza}\nfooter`), { trackTempC: 21.2, airTempC: 19.9, humidityPct: 66, trackStatus: 'wet' });
});
check('a line without the degree sign is still read', () => {
  assert.equal(parseConditions(spa.replaceAll('°C', 'C')).trackStatus, 'dry');
});
check('a sheet with no conditions line has none', () => {
  assert.deepEqual(parseConditions('Clas No Driver'), { trackTempC: null, airTempC: null, humidityPct: null, trackStatus: null });
});
check('only the words the sheets use become a wet or dry call', () => {
  assert.equal(wetDryFromTrackStatus('dry'), 'dry');
  assert.equal(wetDryFromTrackStatus('wet'), 'wet');
  assert.equal(wetDryFromTrackStatus(null), null);
  assert.equal(wetDryFromTrackStatus('green'), null);
});

console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}.`);
