/**
 * The current-readings payload the recorder writes once a minute
 * (data/live/weather-minute/now.json), aged at the moment it is served: the
 * file's own ages are frozen when it is written, so a recorder that stopped
 * would otherwise keep showing "1 minute old" forever.
 */

export const NOW_STALE_MIN = Object.freeze({ airport: 30, trackside: 3, model: 45, recorder: 3 });

const ageS = (iso, nowMs) => {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 1000)) : null;
};

const staleAfterMin = (reading) => {
  if (!reading) return null;
  if (reading.tier === 'measured_trackside') return NOW_STALE_MIN.trackside;
  if (reading.tier === 'modeled_nwp' || reading.tier === 'modeled_physics') return NOW_STALE_MIN.model;
  return NOW_STALE_MIN.airport;
};

const reage = (reading, nowMs, recorderStale) => {
  if (!reading) return reading;
  // A modeled value is "observed" at the minute it was computed; its freshness
  // is the recorder's and the forcing's, not its timestamp's.
  const stamp = reading.tier === 'modeled_physics' ? null : reading.observedAt ?? reading.fetchedAt;
  const age = stamp ? ageS(stamp, nowMs) : null;
  const limit = staleAfterMin(reading);
  return {
    ...reading,
    ...(age === null ? {} : { ageS: age }),
    stale: Boolean(reading.stale) || recorderStale || (age !== null && limit !== null && age > limit * 60)
  };
};

export const ageNowPayload = (payload, nowMs = Date.now()) => {
  if (!payload || typeof payload !== 'object') {
    return { schema: 'brycecast.weather-now.v1', active: false, available: false, reason: 'recorder_not_running' };
  }
  const recorderAgeS = ageS(payload.generatedAt, nowMs);
  const recorderStale = recorderAgeS === null || recorderAgeS > NOW_STALE_MIN.recorder * 60;
  if (!payload.active) return { ...payload, available: true, recorderAgeS, recorderStale };
  const readings = payload.readings ?? {};
  return {
    ...payload,
    available: true,
    recorderAgeS,
    recorderStale,
    readings: {
      track: reage(readings.track, nowMs, recorderStale),
      air: reage(readings.air, nowMs, recorderStale),
      wind: reage(readings.wind, nowMs, recorderStale),
      rain: readings.rain
        ? { reported: reage(readings.rain.reported, nowMs, recorderStale), modeled: reage(readings.rain.modeled, nowMs, recorderStale) }
        : null
    }
  };
};

export const SESSION_ID_PATTERN = /^session_[a-z0-9_]{3,80}$/;
