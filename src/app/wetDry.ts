/* Was the track wet? One answer per race, for every place the site says it (the 3D track's weather and caption,
 * the race marks' rain streaks, the race-day tiles, the cards). careerLab.raceWeather already applies the data's
 * precedence and records which source made the call (`wetDrySource`):
 *
 *   1. series_report   the series' own condition line on the official classification ("Wet", "Damp", "Drying")
 *   2. measured        INDY NXT: the nearest airport's precipitation, minute by minute over the race window (NOAA
 *                      ASOS one-minute data and reports); hrrr where it has none (NOAA HRRR, modeled)
 *   3. observed        weather stations near the track (NOAA GHCNh) and race reports, over the race window
 *   4. reanalysis      the Open-Meteo / ECMWF IFS model's rain over the race window (wet at 0.5 mm or more)
 *
 * This file only reads that call and puts it in words, naming its tier, so no page treats an observed call as a
 * modelled one. A call from 1 or 2 also decides whether rain falls in a picture: an observed or reported dry race
 * shows no rain, whatever the model's sky says. (Nov 18 2026, proxy review 2.) */

import { uiDataPackage, type UiRaceWeather } from '../data/uiDataPackage';

export type WetTier = 'series' | 'measured' | 'observed' | 'modelled';

export interface WetDryCall {
  state: 'wet' | 'mixed' | 'dry';
  tier: WetTier;
  /** The track in the source's own terms: "wet track", "damp track", "wet, drying track", "dry at the start, then rain". */
  words: string;
  /** Who made the call, for a caption's brackets: "series report", "measured at Indianapolis International, 14 km away",
   *  "observed, NOAA", "race report", "modeled, Open-Meteo", "modeled, NOAA HRRR". */
  tierWords: string;
  /** False when a report or the stations say dry: no rain is drawn, whatever the model's sky. */
  rainMayFall: boolean;
}

const TRACK_WORDS = ['wet', 'damp', 'drying', 'dry'];

/** "Wet/Drying" -> "wet, drying"; "Overcast / Drying" -> "drying"; "Damp" -> "damp". */
const reportWords = (raw: string | null | undefined): string | null => {
  const parts = (raw ?? '')
    .split(/[\/,]/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => TRACK_WORDS.includes(part));
  return parts.length ? parts.join(', ') : null;
};

/** The observed call's own summary, cut to its first clause: "Mixed. Dry at the start: …, then light rain …" -> "dry at the start, then rain". */
const observedMixedWords = (summary: string | null | undefined): string | null => {
  const m = /^\s*mixed\.\s*([^:.;]+)/i.exec(summary ?? '');
  if (!m) return null;
  const head = m[1].trim().toLowerCase();
  const later = /\bthen\b[^.]*\brain\b/i.test(summary ?? '') && !/rain/.test(head) ? ', then rain' : '';
  return `${head}${later}`;
};

const tierOf = (row: Pick<UiRaceWeather, 'wetDrySource'>): WetTier =>
  row.wetDrySource === 'series_report'
    ? 'series'
    : row.wetDrySource === 'measured'
      ? 'measured'
      : row.wetDrySource === 'observed'
        ? 'observed'
        : 'modelled';

/** "Indianapolis International, 14 km away": the airport behind a minute call (the nearest one). */
export const airportWords = (row: Partial<Pick<UiRaceWeather, 'minute'>> | null | undefined, stationId?: string | null): string | null => {
  const stations = row?.minute?.stations ?? [];
  const station = (stationId ? stations.find((s) => s.id === stationId) : null) ?? stations.find((s) => s.role === 'airport_primary');
  return station ? `${station.name}, ${Math.round(station.distanceKm)} km away` : null;
};

const tierWordsOf = (tier: WetTier, row: Partial<Pick<UiRaceWeather, 'observed' | 'minute' | 'wetDrySource'>>): string => {
  if (tier === 'series') return 'series report';
  if (tier === 'measured') {
    const where = airportWords(row, row.minute?.wetDry?.station ?? null);
    return where ? `measured at ${where}` : 'measured at the nearest airport';
  }
  if (tier === 'modelled') return row.wetDrySource === 'hrrr' ? 'modeled, NOAA HRRR' : 'modeled, Open-Meteo';
  const kinds = new Set((row.observed?.evidence ?? []).map((e) => e.kind));
  return kinds.has('station') ? 'observed, NOAA' : 'race report';
};

/** The wet/dry call for one raceWeather row, or null where the row has none. */
export const wetDryCall = (row: Partial<UiRaceWeather> | null | undefined): WetDryCall | null => {
  if (!row || (row.wetDry !== 'wet' && row.wetDry !== 'mixed' && row.wetDry !== 'dry')) return null;
  const tier = tierOf(row as UiRaceWeather);
  const state = row.wetDry;
  let words: string;
  if (state === 'wet') words = 'wet track';
  else if (state === 'dry') words = 'dry track';
  else {
    const said =
      tier === 'series'
        ? reportWords(row.seriesReport?.conditionRaw)
        : tier === 'measured'
          ? row.minute?.wetDry?.words ?? null
          : tier === 'observed'
            ? observedMixedWords(row.observed?.summary)
            : null;
    words = said ? (/track|rain|start|end/.test(said) ? said : `${said} track`) : 'wet for part of the race';
  }
  return { state, tier, words, tierWords: tierWordsOf(tier, row as UiRaceWeather), rainMayFall: tier === 'modelled' || state !== 'dry' };
};

/** The call for one race by its session id; where careerLab.raceWeather has no row, the older per-race wet/dry
 *  (`raw`: 'wet' | 'mixed' | 'damp' | 'drying' | 'dry') in plain words, with no tier to name. */
export const wetCallFor = (sessionId: string | null | undefined, raw?: string | null): WetDryCall | null => {
  const row = sessionId ? uiDataPackage.screens.careerLab.raceWeather?.[sessionId] : undefined;
  const call = wetDryCall(row);
  if (call) return call;
  const r = (raw ?? '').trim().toLowerCase();
  if (!r) return null;
  if (r === 'dry') return { state: 'dry', tier: 'modelled', words: 'dry track', tierWords: '', rainMayFall: true };
  if (r === 'wet') return { state: 'wet', tier: 'modelled', words: 'wet track', tierWords: '', rainMayFall: true };
  const said = reportWords(r);
  return { state: 'mixed', tier: 'modelled', words: said ? `${said} track` : 'wet for part of the race', tierWords: '', rainMayFall: true };
};

/** "damp track (series report)", "dry at the start, then rain (observed, NOAA)", "wet track (modeled, Open-Meteo)":
 *  the words every card and tip puts a race's track in. */
export const wetPhrase = (call: WetDryCall): string => (call.tierWords ? `${call.words} (${call.tierWords})` : call.words);

/** The phrase for a wet or partly wet race; null for a dry or unknown one (cards name only the wet ones). */
export const wetPhraseFor = (sessionId: string | null | undefined, raw?: string | null): string | null => {
  const call = wetCallFor(sessionId, raw);
  return call && call.state !== 'dry' ? wetPhrase(call) : null;
};
