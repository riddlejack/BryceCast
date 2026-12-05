import uiDataPackageJson from '../../analysis/ui-data-package/ui-data-package.json';

export interface UiSourceRef {
  key: string;
  path: string;
  note: string;
}

export interface UiCareerRival {
  driverId: string | null;
  driverName: string;
  racesTogether: number | null;
  bryceAhead: number | null;
  bryceBehind: number | null;
  headToHeadWinRate: number | null;
  avgFinishDeltaVsRival: number | null;
  sameTeamRaces: number | null;
  notableRaces: Array<{ label: string; finishDelta: number | null }>;
}

export type UiCareerMomentKind =
  | 'first_car_win'
  | 'first_indy_nxt_race'
  | 'best_indy_nxt_finish'
  | 'daytona_24'
  | 'wwtr_mechanical';

export interface UiUnclassifiedRace {
  sessionId: string;
  eventId: string | null;
  eventName: string | null;
  eventStartDate: string | null;
  /** The race's own day (YYYY-MM-DD, local) from its official start; eventStartDate is the meeting's first day. */
  raceDate?: string | null;
  seriesId: string | null;
  seriesName: string | null;
  seasonYear: number | null;
  trackId: string | null;
  trackName: string | null;
  country: string | null;
  status: string | null;
  raceNumber?: number | null;
  startPosition?: number | null;
  fieldSize?: number | null;
  lapsCompleted?: number | null;
  trackType?: string | null;
}

/** Weather over one race, from its official start to start + its length (`window.basis`
 *  'session_sheet'), or 09:00-18:00 local on race day ('race_day'). The figures are
 *  ECMWF IFS hourly values via Open-Meteo (Best match), always `source.tier` 'modelled'. Wet or dry comes
 *  from the official series condition report where one exists (`wetDrySource`
 *  'series_report'), then an observed call ('observed'), else from the reanalysis rain (wet at 0.5 mm or more; it never says
 *  mixed). A modelled dry is weak evidence: see raceWeatherSummary.calibration. */
/** A minute in a minute file's summary (docs/data/WEATHER_MINUTE_FORMAT.md): the green flag's or the checkered flag's. */
export interface UiWeatherMinuteSnapshot {
  t: string;
  airC: number | null;
  airSrc: string | null;
  trackC: number | null;
  trackSrc: string | null;
  rhPct: number | null;
  windKph: number | null;
  windDirDeg: number | null;
  gustKph: number | null;
  windSrc: string | null;
  rainMmH: number | null;
  precipSrc: string | null;
  sky: 'clear' | 'partly' | 'overcast' | null;
  skySrc: string | null;
}

/** INDY NXT races: the minute file's summary over the race window, and where the replay loads the minutes from. */
export interface UiRaceWeatherMinute {
  /** Under the site root: fetch `/${file}`. */
  file: string;
  /** UTC minutes, green flag to the minute after the checkered flag. */
  window: { start: string; end: string };
  timezone: string;
  stations: Array<{ id: string; name: string; distanceKm: number; role: 'trackside' | 'airport_primary' | 'airport_secondary' }>;
  start: UiWeatherMinuteSnapshot | null;
  end: UiWeatherMinuteSnapshot | null;
  air: { meanC: number | null; minC: number | null; maxC: number | null; src: Record<string, number> };
  rh: { meanPct: number | null; minPct: number | null; maxPct: number | null };
  track: { meanC: number | null; minC: number | null; maxC: number | null; basis: 'measured' | 'modeled' | null; src: Record<string, number> };
  wind: { meanKph: number | null; minKph: number | null; maxKph: number | null; gustMaxKph: number | null; fromDeg: number | null; src: Record<string, number> };
  precip: { totalMm: number | null; minutes: number; before60Mm: number | null; src: Record<string, number> };
  sky: { category: 'clear' | 'partly' | 'overcast' | 'rain' | 'storm' | null; minutes: Record<string, number>; airportCover: Record<string, number>; src: Record<string, number> };
  coverage: { airMeasuredPct: number | null; trackMeasuredPct: number | null; windMeasuredPct: number | null; precipMeasuredPct: number | null };
  wetDry: { call: 'wet' | 'dry' | 'mixed' | null; source: string | null; words?: string; station?: string; rainMinutes?: number; mm?: number };
  /** NOAA MRMS radar rain over the circuit in the window (the minute file's summary.radar), where the file has radar. */
  radar?: {
    coveredPct: number | null;
    totalMm: number | null;
    rainMinutes: number;
    firstRain: string | null;
    peakMmH: number | null;
    peakAt: string | null;
    maxCellMmH: number | null;
    before60Mm: number | null;
    call: 'wet' | 'dry' | 'mixed' | null;
  };
}

export interface UiRaceWeather {
  sessionId: string;
  window: { start: string; end: string; basis: 'session_sheet' | 'race_day' };
  sky: 'clear' | 'partly' | 'overcast' | 'rain' | 'storm';
  wetDry: 'wet' | 'dry' | 'mixed' | null;
  /** measured: the airport's precipitation over the race window (INDY NXT minute weather); hrrr: NOAA HRRR there. */
  wetDrySource: 'series_report' | 'observed' | 'reanalysis' | 'measured' | 'hrrr' | null;
  /** minute: INDY NXT, minute by minute (the figures below are the race window's minute means); hourly: the
   *  ECMWF IFS model's hourly average. */
  grain?: 'minute' | 'hourly';
  /** Track temperature over the race, minute weather only. */
  trackC?: number | null;
  minute?: UiRaceWeatherMinute | null;
  /** The hourly model's figures, kept beside minute weather. */
  hourly?: Pick<UiRaceWeather, 'sky' | 'wetDry' | 'rainMm' | 'cloudPct' | 'windKph' | 'gustKph' | 'windFromDeg' | 'tempC' | 'source' | 'modelWetDry'> & { wetDrySource: 'series_report' | 'observed' | 'reanalysis' | null } | null;
  rainMm: number | null;
  cloudPct: number | null;
  windKph: number | null;
  gustKph: number | null;
  /** The direction the wind blows FROM, degrees clockwise from north. */
  windFromDeg: number | null;
  tempC: number | null;
  source: { name: string; tier: 'observed' | 'measured' | 'modelled'; url: string | null };
  /** The official condition words ("Wet", "Damp"), where the series reported them. */
  seriesReport: { conditionRaw: string | null; source: string | null; url: string | null } | null;
  /** Where no series report exists and the reanalysis call was checked: the nearest
   *  stations' observed reports (NOAA GHCNh) and race reports behind `wetDry`. */
  observed: { summary: string; call?: 'wet' | 'dry' | 'mixed'; evidence: Array<{ kind: 'station' | 'report'; url: string; source?: string; station?: string; distanceKm?: number; path?: string }> } | null;
  /** What the reanalysis alone calls (wet or dry), kept beside an official or observed call. */
  modelWetDry: 'wet' | 'dry' | null;
}

export interface UiRaceWeatherSummary {
  schemaVersion: string;
  source: string;
  grain: string;
  rules: Record<string, string>;
  coverage: {
    races: number;
    byBasis: Record<string, number>;
    byWetDrySource: Record<string, number>;
    bySky: Record<string, number>;
    /** Races whose day the weather archive has not published yet. */
    pending: Array<{ sessionId: string; raceDate: string; daysAfterRace: number; unfinishedDays: string[]; reason: string }>;
    skipped: Array<{ sessionId: string; reason: string }>;
  };
  calibration: {
    races: number;
    agree: number;
    officialWetOrMixed: number;
    modelCaughtWetOrMixed: number;
    officialDry: number;
    modelCalledDry: number;
    allDryBaselineAgree: number;
    skyRainAgree: number;
    note: string;
  };
  sourceRefs: UiSourceRef[];
}

export interface UiCareerMoment {
  sessionId: string;
  shortLabel: string;
  kind: UiCareerMomentKind;
}

export interface UiSeasonLapMix {
  seasonYear: number;
  races: number;
  totalLaps: number;
  top5LapShare: number;
  top10LapShare: number;
  positions: Array<{ position: number; laps: number }>;
}

/* ---------- the campaigns: every championship season as a points arc ---------- */

/** One scored race inside a campaign arc. Cumulative points climb in the order
 *  the points were banked; standing is sourced per round for INDY NXT only. */
export interface UiSeasonCampaignRace {
  raceIndex: number;
  sessionId: string;
  raceLabel: string;
  roundIndex: number | null;
  raceDate: string | null;
  racePoints: number;
  cumulativePoints: number;
  finishPosition: number | null;
  startPosition: number | null;
  standingRank: number | null;
  pointsBehindLeader: number | null;
  leaderDriver: string | null;
  status: string | null;
  /** True when the race has its own race page, so the mark can navigate. */
  hasRacePage: boolean;
  raceHref: string;
}

/** One championship season told as a points arc. `renderMode` records how much
 *  the data supports: a real round-by-round arc, an official-total-only
 *  endpoint, or (in `excluded`) no sourced points at all. */
export interface UiSeasonCampaign {
  seasonYear: number | null;
  seriesId: string;
  seriesName: string;
  seriesShort: string;
  renderMode: 'arc' | 'endpoint';
  isCurrent: boolean;
  inProgress: boolean;
  races: UiSeasonCampaignRace[];
  /** Sum of banked race points (the arc's terminus). Null for endpoint mode. */
  earnedPoints: number | null;
  officialSeasonPoints: number | null;
  officialStandingRank: number | null;
  raceCount: number;
  roundCount: number | null;
  startsOfficial: number | null;
  /** True when banked points equal the official total; null when unknowable. */
  reconciles: boolean | null;
  /** Present (and required) when banked points differ from the official total. */
  reconciliationNote: string | null;
  note: string;
  sourceState: string;
  provenanceRefs: string[];
}

export interface UiSeasonCampaignExclusion {
  seriesId: string;
  seriesName: string;
  seriesShort: string;
  seasonYear: number | null;
  raceCount: number;
  reason: string;
}

export interface UiSeasonCampaigns {
  schemaVersion: string;
  question: string;
  campaigns: UiSeasonCampaign[];
  excluded: UiSeasonCampaignExclusion[];
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

/* ---------- small-series stories (F1600 events, FROC campaign, the origin) ----------
 *
 *  Three Career-chapter modules sized to what their records hold. The points
 *  arc for F1600 lives in the campaigns; here F1600 gets its event-by-event and
 *  qualifying view. FROC is a two-round guest campaign with its honest
 *  rounds-run denominator. The origin is a sourced context timeline, not a
 *  statistical chapter. */

export interface UiF1600EventRace {
  raceNumber: number | null;
  sessionId: string;
  finishPosition: number | null;
  status: string | null;
  isPodium: boolean;
  hasRacePage: boolean;
  raceHref: string;
}

export interface UiF1600Event {
  roundIndex: number | null;
  eventName: string | null;
  trackName: string;
  eventDate: string | null;
  /** F1600 records where he qualified, but no grid column, so nothing is
   *  differenced from it. Null for the one round with a sourcing mismatch. */
  qualifying: { rank: number | null; fieldSize: number | null; bestLapTime: string | null } | null;
  races: UiF1600EventRace[];
}

export interface UiF1600SeasonStory {
  seriesId: string;
  seriesName: string;
  seriesShort: string;
  seasonYear: number;
  totals: {
    raceCount: number;
    classifiedRaces: number;
    dnsRaces: number;
    podiums: number;
    bestFinish: number | null;
    bestFinishCount: number;
    bestQualiRank: number | null;
    qualifyingSessions: number;
    roundCount: number;
    roundsWithQualifying: number;
    /** Always 0 for F1600 — the season carries no sourced grid positions. */
    startsSourced: number;
  };
  events: UiF1600Event[];
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export interface UiFrocEventRace {
  raceNumber: number | null;
  sessionId: string;
  finishPosition: number | null;
  startPosition: number | null;
  positionGain: number | null;
  status: string | null;
  isWin: boolean;
  isPodium: boolean;
  hasRacePage: boolean;
  raceHref: string;
}

export interface UiFrocQualifying {
  sessionName: string | null;
  rank: number | null;
  fieldSize: number | null;
  bestLapTime: string | null;
  isReverseGrid: boolean;
}

export interface UiFrocEvent {
  roundIndex: number | null;
  eventName: string | null;
  trackName: string;
  eventDate: string | null;
  qualifying: UiFrocQualifying[];
  races: UiFrocEventRace[];
}

export interface UiFrocRoundRef {
  roundIndex: number | null;
  eventName: string | null;
  trackName: string;
  eventDate: string | null;
}

export interface UiFrocCampaignStory {
  seriesId: string;
  seriesName: string;
  seriesShort: string;
  seasonYear: number;
  coverage: {
    roundsInSeries: number;
    roundsRun: number;
    racesInSeason: number;
    racesRun: number;
    startsSourced: number;
  };
  totals: {
    wins: number;
    podiums: number;
    bestFinish: number | null;
    gainedRaces: number;
    qualifyingSessions: number;
    bestQualiRank: number | null;
  };
  events: UiFrocEvent[];
  /** The rounds of the championship Bryce did not contest — named, not hidden. */
  absentRounds: UiFrocRoundRef[];
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export type UiOriginMilestoneKind =
  | 'karting_fast_time'
  | 'karting_track_record'
  | 'karting_championship_milestone'
  | 'career_award';

export interface UiOriginMilestone {
  id: string;
  year: number | null;
  date: string | null;
  kind: UiOriginMilestoneKind;
  label: string;
  detail: string;
  /** A short badge (a lap time, "Champion", "Runner-up", "Scholarship"). */
  figure: string | null;
  sourceId: string | null;
  sourceName: string | null;
  sourceUrl: string | null;
}

/** A cited source, carrying explicit provenance: `archived` is true only for a
 *  web-archive capture, so the UI never mislabels a direct official page. */
export interface UiCitedSource {
  sourceId: string;
  sourceName: string;
  sourceUrl: string | null;
  archived: boolean;
}

export interface UiOriginMilestones {
  schemaVersion: 'brycecast.originMilestones.v1';
  /** The year the sourced race-by-race record begins (F1600, 2019). */
  recordStartsYear: number;
  items: UiOriginMilestone[];
  sources: UiCitedSource[];
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

/** The 2020 Team USA Scholarship, told on the Formula Ford chapter as the award
 *  that funded the UK move — sourced context, not a pre-record karting fact. */
export interface UiFormulaFordBridge {
  schemaVersion: 'brycecast.formulaFordBridge.v1';
  year: number | null;
  scholarship: UiOriginMilestone;
  sources: UiCitedSource[];
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export interface UiSmallSeriesStories {
  schemaVersion: 'brycecast.smallSeriesStories.v1';
  f1600: UiF1600SeasonStory | null;
  froc: UiFrocCampaignStory | null;
  origin: UiOriginMilestones;
  formulaFordBridge: UiFormulaFordBridge | null;
}

export type UiCareerConfidenceClass = 'observed_exact' | 'observed_lower_bound' | 'modeled_range' | 'unknown';

export interface UiCareerAtlasSeriesSpan {
  seriesId: string;
  seriesName: string;
  seriesShort: string;
  raceCount: number;
  firstYear: number;
  lastYear: number;
  firstRaceDate: string;
  latestRaceDate: string;
  bestFinish: number | null;
  latestRace: {
    sessionId: string;
    eventId: string;
    raceDate: string;
    raceLabel: string;
    raceHref: string;
  };
}

export interface UiCareerAtlasVenue {
  venueId: string;
  trackName: string;
  trackIds: string[];
  country: string;
  region: 'North America' | 'Europe' | 'Oceania';
  lat: number;
  lon: number;
  projected: { x: number; y: number };
  raceCount: number;
  firstYear: number;
  lastYear: number;
  bestFinish: number | null;
  seriesSpans: UiCareerAtlasSeriesSpan[];
  dominantChapter: UiCareerAtlasSeriesSpan;
  latestRace: {
    sessionId: string;
    eventId: string;
    raceDate: string;
    raceLabel: string;
    raceHref: string;
  };
  coordinateSources: string[];
  confidence: {
    coordinates: 'observed_exact';
    raceCount: 'observed_exact';
    seriesSpans: 'observed_exact';
    bestFinish: 'observed_exact' | 'unknown';
    latestRace: 'observed_exact';
  };
}

export interface UiCareerAtlas {
  schemaVersion: 'brycecast.careerAtlas.v3';
  naturalEarth: {
    dataset: string;
    sourceCommit: string;
    sourceUrl: string;
    downloadPage: string;
    license: 'public_domain';
    licenseUrl: string;
    sourceSha256: string;
  };
  geometry: {
    projection: 'equirectangular_wrapped';
    crop: {
      lonMin: number;
      lonMax: number;
      latMin: number;
      latMax: number;
      paddingLongitudeDegrees: number;
      paddingLatitudeDegrees: number;
    };
    canvas: { width: number; height: number };
    simplification: { method: 'closed_ring_ramer_douglas_peucker'; tolerancePx: number };
    sourceFeatureCount: number;
    sourcePointCount: number;
    clippedPointCount: number;
    simplifiedPointCount: number;
    ringCount: number;
    fillRule: 'evenodd';
    landPath: string;
    landPathSha256: string;
  };
  globe: {
    projection: 'orthographic';
    texture: {
      path: 'analysis/career-atlas/output/world_land_texture.png';
      width: 1024;
      height: 512;
      format: 'png_grayscale_land_mask';
      sha256: string;
      sourceFeatureCount: 127;
    };
    defaultCenter: { longitude: number; latitude: number };
    zoom: { min: 1; max: 32 };
  };
  venues: UiCareerAtlasVenue[];
  venueCount: number;
  raceCount: number;
  confidenceClasses: UiCareerConfidenceClass[];
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export interface UiRestartCareer {
  totalRestarts: number;
  bryceRestartsCounted: number;
  bryceGained: number;
  bryceHeld: number;
  bryceSlipped: number;
  bryceNet: number;
  avgBryceNetPerRestart: number | null;
  fieldAvgNetPerRestart: number | null;
  restartsBeatFieldMedian: number;
  racesSoleBestInField: number;
  racesWithRestarts: number;
}

export interface UiRestartByRace {
  sessionId: string;
  seasonYear: number | null;
  raceLabel: string;
  trackName: string;
  trackType: string;
  venueSlug: string;
  eventStartDate: string | null;
  roundIndex: number | null;
  restartCount: number | null;
  bryceRestartsCounted: number | null;
  bryceNet: number | null;
  bryceGained: number | null;
  bryceHeld: number | null;
  bryceSlipped: number | null;
  bryceRankInField: number | null;
  fieldSizeRanked: number | null;
  /** Median of every classified driver's summed restart movement this race. */
  fieldMedianNet: number | null;
  /** True when Bryce's day net strictly beat that median — the gold-day flag. */
  bryceBeatFieldTypical: boolean;
  soleBestInField: boolean;
  coBestInField: boolean;
  coverageNote: string;
}

export interface UiRestartByVenue {
  venueSlug: string;
  trackName: string;
  trackType: string;
  seasons: string;
  races: number;
  restarts: number;
  bryceRestartsCounted: number;
  bryceNet: number;
  bryceGained: number;
  bryceHeld: number;
  bryceSlipped: number;
  avgBryceNetPerRestart: number | null;
  fieldAvgNetPerRestart: number | null;
}

export interface UiRestartBySeason {
  seasonYear: number | null;
  races: number;
  restarts: number;
  bryceRestartsCounted: number;
  bryceNet: number;
  bryceGained: number;
  bryceHeld: number;
  bryceSlipped: number;
  avgBryceNetPerRestart: number | null;
  fieldAvgNetPerRestart: number | null;
}

/** The restart field baseline (Brief K v2): how far the whole field typically
 *  moves on a restart at one venue, so Bryce's figure reads against a norm.
 *  `meanAbsoluteFieldMove` is the mean absolute place change per car per restart.
 *  v1 covers INDY NXT 2024→present (the first slice); the same shape later
 *  extends to an earlier `spanFirstSeason` from the lake with no UI rework. */
export interface UiRestartVenueBaseline {
  venueSlug: string;
  trackName: string;
  trackType: string;
  seasons: string;
  spanFirstSeason: number | null;
  spanLastSeason: number | null;
  restarts: number;
  driverObservations: number;
  meanAbsoluteFieldMove: number | null;
  medianFieldMove: number | null;
  /** True once the venue has ≥ 3 restarts — enough to read as a norm, not one day. */
  stable: boolean;
}

/** The series-wide field baseline across every covered restart. */
export interface UiRestartFieldBaseline {
  scope: string;
  precision: 'lap-chart';
  coverageTier: string;
  spanFirstSeason: number | null;
  spanLastSeason: number | null;
  restarts: number;
  driverObservations: number;
  meanAbsoluteFieldMove: number | null;
  medianFieldMove: number | null;
  minStableRestarts: number;
  note: string;
}

/** The Restart Report Card contract: v1 fed by the lap-chart derivation
 *  (`precision: 'lap-chart'`); per-second lake data later swaps `precision`
 *  and refines the windows with no UI rework. */
export interface UiRestartReport {
  schemaVersion: 'brycecast.restartReport.v1';
  precision: 'lap-chart';
  windowLaps: number | null;
  coverage: {
    indyNxtRaceSessions: number;
    sessionsWithLapChart: number;
    racesWithRestarts: number;
    racesNoCaution: number;
    endOfRaceCautionsExcluded: number;
    racesUncovered: number;
  };
  career: UiRestartCareer;
  /** Brief K v2, additive: series-wide and per-venue field baselines. Optional so
   *  v1 consumers are untouched; absent only on packages built before K v2. */
  fieldBaseline?: UiRestartFieldBaseline;
  venueBaselines?: UiRestartVenueBaseline[];
  byRace: UiRestartByRace[];
  byVenue: UiRestartByVenue[];
  bySeason: UiRestartBySeason[];
  handVerification: Array<{
    sessionId: string;
    raceLabel: string;
    restarts: Array<Record<string, number | string | null>>;
  }>;
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export type UiQualiSourceFamily = 'official_qualifying' | 'qualifying_session_result';

export interface UiQualifyingLayerBySeries {
  seriesId: string;
  seriesName: string;
  firstSeason: number | null;
  sourceFamilies: UiQualiSourceFamily[];
  qualifyingSessions: number;
  avgQualiRank: number | null;
  bestQualiRank: number | null;
  avgQualiFieldSize: number | null;
  conversionRaces: number;
  finishedAhead: number;
  held: number;
  finishedBehind: number;
}

export interface UiQualifyingLayerBySeriesSeason {
  seriesId: string;
  seriesName: string;
  seasonYear: number | null;
  sourceFamily: UiQualiSourceFamily;
  qualifyingSessions: number;
  gridSettingSessions: number;
  avgQualiRank: number | null;
  bestQualiRank: number | null;
  avgQualiFieldSize: number | null;
  conversionRaces: number;
  finishedAhead: number;
  held: number;
  finishedBehind: number;
  avgQualiRankConverted: number | null;
  avgFinishConverted: number | null;
}

export interface UiQualifyingLayer {
  schemaVersion: 'brycecast.qualifyingLayer.v1';
  coverage: {
    bryceRaces: number;
    qualifyingAppearances: number;
    seriesWithQualifying: number;
    seriesWithConversion: number;
    conversionRaces: number;
    excludedRaces: number;
    excludedReasons: Record<string, number>;
    appearancesByFamily: Record<string, number>;
  };
  career: {
    qualifyingAppearances: number;
    gridSettingSessions: number;
    avgQualiRank: number | null;
    bestQualiRank: number | null;
    conversionRaces: number;
    finishedAhead: number;
    held: number;
    finishedBehind: number;
    avgQualiRankConverted: number | null;
    avgFinishConverted: number | null;
  };
  bestQualifying: {
    rank: number;
    occurrences: number;
    seriesName: string | null;
    seasonYear: number | null;
    fieldSizes: number[];
  } | null;
  sourceFamilyMap: Array<{
    seriesId: string;
    seriesName: string;
    seasonYear: number | null;
    families: Record<string, number>;
    primaryFamily: UiQualiSourceFamily;
  }>;
  bySeries: UiQualifyingLayerBySeries[];
  bySeriesSeason: UiQualifyingLayerBySeriesSeason[];
  conversionSample: Array<{
    raceSessionId: string;
    seriesName: string;
    seasonYear: number | null;
    eventName: string;
    raceLabel: string;
    sourceFamily: UiQualiSourceFamily;
    qualiRank: number | null;
    qualiFieldSize: number | null;
    finish: number | null;
    conversionOutcome: 'ahead' | 'held' | 'behind';
  }>;
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export interface UiCautionCategory {
  category: string;
  count: number;
}

export interface UiCautionEvent {
  sessionId: string;
  seasonYear: number | null;
  trackName: string;
  venueSlug: string;
  startLap: number | null;
  endLap: number | null;
  durationLaps: number | null;
  totalRaceLaps: number | null;
  /** Start lap over the race distance run, 0..1 — the strip chart's x position. */
  lapFraction: number | null;
  /** 'opening' | 'middle' | 'final' | 'unknown'. */
  third: string;
  restartLap: number | null;
  ranToFlag: boolean;
  category: string;
}

export interface UiCautionByVenue {
  venueSlug: string;
  trackName: string;
  trackType: string;
  /** Semicolon-joined seasons visited, e.g. "2024;2025;2026". */
  seasons: string;
  races: number | null;
  cautions: number | null;
  medianPerRace: number | null;
  minPerRace: number | null;
  maxPerRace: number | null;
  meanPerRace: number | null;
  opening: number | null;
  middle: number | null;
  final: number | null;
  /** 'opening' | 'middle' | 'final' | '' when tied — the strict modal third. */
  dominantThird: string;
  ranToFlagCount: number | null;
  medianDurationLaps: number | null;
  categories: UiCautionCategory[];
}

export interface UiCautionByRace {
  sessionId: string;
  seasonYear: number | null;
  raceLabel: string;
  trackName: string;
  trackType: string;
  venueSlug: string;
  eventStartDate: string | null;
  totalRaceLaps: number | null;
  cautionCount: number | null;
  cautionLapsTotal: number | null;
  opening: number | null;
  middle: number | null;
  final: number | null;
  ranToFlagCount: number | null;
  medianDurationLaps: number | null;
  categories: UiCautionCategory[];
}

/** The Caution Atlas contract: a descriptive per-venue count of full-course
 *  cautions (`precision: 'official-report'`). Counting only — no probabilities,
 *  no predictions. A per-second source could later refine placement with no UI
 *  rework. Gold is absent by design: a caution is not a Bryce moment. */
export interface UiCautionAtlas {
  schemaVersion: 'brycecast.cautionAtlas.v1';
  precision: 'official-report';
  asOfDate: string | null;
  coverage: {
    indyNxtRaceSessions: number;
    racesConsidered: number;
    racesWithCaution: number;
    racesCautionFree: number;
    racesWithoutChart: number;
    totalCautions: number;
  };
  totals: {
    cautions: number;
    byCategory: Record<string, number>;
    byThird: { opening: number; middle: number; final: number; unknown: number };
  };
  byVenue: UiCautionByVenue[];
  byRace: UiCautionByRace[];
  events: UiCautionEvent[];
  thirdsDefinition: string;
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export interface UiCareerLifeStats {
  schemaVersion: 'brycecast.careerLifeStats.v2';
  personalRaceMileage: {
    raceRows: number;
    coveredRaceRows: number;
    laps: number;
    miles: number;
    confidenceClass: 'observed_exact';
    metricGrain: 'driver_physical_race';
  };
  /* Every session id already summed into `personalRaceMileage.miles`. A live or
   * replayed session whose id is in this set is ALREADY counted — the odometer
   * must not add its provisional mileage a second time (the 7,053 double-count).
   * Sits at the lifeStats root (not inside personalRaceMileage, which the data
   * validator pins to the summary.json shape). */
  coveredSessionIds: string[];
  physicalSessionMileage: {
    sessionRows: number;
    exact: { sessions: number; laps: number; miles: number; confidenceClass: 'observed_exact' };
    lowerBound: { sessions: number; laps: number; miles: number; confidenceClass: 'observed_lower_bound' };
    unknown: { sessions: number; confidenceClass: 'unknown' };
    floor: { laps: number; miles: number; confidenceClass: 'observed_lower_bound' };
    excludedAggregateSessions: number;
    /** Sessions measured on a different layout than their event's track (lap speeds say so). */
    remeasuredLayoutSessions: number;
    metricGrain: 'driver_physical_session';
  };
  travel: {
    greatCircleMinimum: { miles: number; label: string; confidenceClass: 'observed_exact' };
    routeAdjustedMinimum: {
      lowMiles: number;
      baseMiles: number;
      highMiles: number;
      confidenceClass: 'modeled_range';
      assumptions: { driveProxy: string; flightProxy: string };
    };
    actualTravel: { confidenceClass: 'unknown'; blockedBy: ['seasonBase', 'returnHomeFrequency'] };
  };
  countries: number;
  venues: number;
  longestLeg: { fromTrackName: string; toTrackName: string; miles: number } | null;
  farthestVenuePair: { fromTrackName: string; toTrackName: string; miles: number } | null;
  coverageGaps: string[];
  resourceModels: {
    fuel: { confidenceClass: 'modeled_range'; rows: number; table: string };
    tires: { confidenceClass: 'modeled_range'; rows: number; table: string };
  };
  mileageBreakdowns: Array<{
    dimensionType: 'season' | 'series' | 'session_type' | 'venue' | 'country' | 'confidence_class';
    dimensionValue: string;
    confidenceClass: 'observed_exact' | 'observed_lower_bound' | 'unknown';
    sessionCount: number;
    lapsFloor: number;
    milesFloor: number;
  }>;
  travelModeBreakdown: Array<{
    travelModeProxy: 'same_venue' | 'drive_proxy' | 'flight_proxy';
    legCount: number;
    greatCircleMiles: number;
    routeAdjustedLowMiles: number;
    routeAdjustedBaseMiles: number;
    routeAdjustedHighMiles: number;
    confidenceClass: 'observed_exact' | 'modeled_range';
  }>;
  fuelEstimateRanges: Array<{
    seriesId: string;
    seriesName: string;
    seasonYear: number;
    chassis: string;
    observedMilesFloor: number;
    estimatedFuelLowLiters: number;
    estimatedFuelBaseLiters: number;
    estimatedFuelHighLiters: number;
    confidenceClass: 'modeled_range';
    /** 'stated_for_season', or 'carried_forward_from_<year>' past the last row of its series. */
    assumptionBasis: string;
    formula: string;
    sourceUrl: string;
    sensitivityDrivers: string;
  }>;
  tireEstimateRanges: Array<{
    seriesId: string;
    seriesName: string;
    seasonYear: number;
    chassis: string;
    tireSupplier: string;
    observedSessionsWithLaps: number;
    unknownLapSessionsExcluded: number;
    estimatedUniqueTiresLow: number;
    estimatedUniqueTiresBase: number;
    estimatedUniqueTiresHigh: number;
    confidenceClass: 'modeled_range';
    /** 'stated_for_season', or 'carried_forward_from_<year>' past the last row of its series. */
    assumptionBasis: string;
    formula: string;
    sourceUrl: string;
    sensitivityDrivers: string;
  }>;
  venueSources: Array<{
    trackName: string;
    trackIds: string[];
    lengthSources: string[];
    coordsSources: string[];
  }>;
  /* The Career page's figures, from analysis/career-life-stats/output/career_figures.json. */
  figureClasses: Record<UiCareerFigureClass, string>;
  span: { firstDay: string; lastDay: string; days: number; weeks: number };
  figures: UiCareerFigure[];
  lifeShare: UiCareerLifeShare;
  weeksGrid: UiCareerWeeksGrid;
  travelLegs: UiCareerTravelLegs;
  otherDrivers: UiCareerOtherDrivers;
  timeBreakdown: UiCareerTimeBreakdown;
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

/** One row per other driver record in his races (the odometer's dots):
 *  [name, index into `series` of the first race they shared, its year,
 *  races shared, '' | 'artifact' (a garbled entry) | 'variant' (a likely
 *  second spelling)]. Single-seater rivals first, then Daytona only. */
export interface UiCareerOtherDrivers {
  how: string;
  columns: string[];
  singleSeaterCount: number;
  series: string[];
  rows: Array<[string, number, number, number, '' | 'artifact' | 'variant']>;
}

export interface UiCareerTimePart {
  display: string;
  hours: number;
  count: number;
}

/** The parts behind the time-in-the-car figures, formatted as their figures are. */
export interface UiCareerTimeBreakdown {
  how: string;
  timedRaces: UiCareerTimePart;
  untimedRaces: UiCareerTimePart;
  racesWithoutLaps: number;
  otherSessions: UiCareerTimePart;
  raceCount: number;
}

/** counted: exact from the data. lower_bound: the true figure is at least this
 *  (display ends in "+"). modelled_range: an estimate built on stated assumptions. */
export type UiCareerFigureClass = 'counted' | 'lower_bound' | 'modelled_range';

export interface UiCareerFigure {
  id: string;
  label: string;
  class: UiCareerFigureClass;
  unit: string;
  /** Single value; null for a modelled range. Hours for time figures, percent for shares. */
  value: number | null;
  /** low/base/high for modelled ranges; low/high (base null) for a people range on a counted record total. */
  range: { low: number; base: number | null; high: number } | null;
  /** Ready-to-show value, e.g. "7,316", "71 h 46 min+", "886 to 1,591". Whole numbers; "at least" values round down. */
  display: string;
  /** "of N": e.g. 98 of 150 races, 177 of 2,699 days. */
  denominator: { value: number; unit: string } | null;
  /** Breakdown, e.g. cautions: contact 6, spin 1. */
  parts: Array<{ label: string; value: number }> | null;
  /** "career", or a narrower scope such as "INDY NXT only". */
  scope: string;
  /** One plain sentence on how the figure was made. */
  how: string;
  caveat: string | null;
  /** A record (closest finish, fastest lap): the race or session it comes from. */
  record?: {
    sessionId: string;
    date: string;
    trackId?: string;
    lapSeconds?: number;
    lengthMi?: number;
    otherDriverId?: string;
    finishPosition?: number;
    otherFinishPosition?: number;
    basis?: string;
  };
}

export interface UiCareerLifeShare {
  birthDate: string;
  /** Internal provenance note; not for the page. */
  birthDateProvenance: string;
  asOf: string;
  firstRaceDate: string;
  lastRaceDate: string;
  figures: UiCareerFigure[];
}

export interface UiCareerWeeksGrid {
  firstWeek: string;
  lastWeek: string;
  weekCount: number;
  raceWeekCount: number;
  how: string;
  /** One entry per ISO week, in order; `races` is empty for a week with no race meeting. */
  weeks: Array<{
    isoWeek: string;
    monday: string;
    races: Array<{
      eventId: string;
      seriesId: string;
      eventName: string;
      /** Races of this event dated in this week (0 when only its practice fell here). */
      raceCount: number;
      bestFinish: number | null;
    }>;
  }>;
}

export interface UiCareerTravelLegEnd {
  eventId: string;
  trackName: string;
  country: string;
  lat: number;
  lon: number;
  /** The event's start date. */
  date: string;
}

export interface UiCareerTravelLegs {
  legCount: number;
  totalMiles: number;
  class: 'lower_bound';
  how: string;
  legs: Array<{
    index: number;
    from: UiCareerTravelLegEnd;
    to: UiCareerTravelLegEnd;
    greatCircleMiles: number;
    /** A rule of thumb (same country and under 750 miles = drive), not how he travelled. */
    modeProxy: 'drive' | 'flight' | 'same_venue';
    runningMiles: number;
  }>;
}

export interface UiChartSpec {
  displayPolicy?: string;
  fields?: string[];
  filter?: Record<string, string>;
  id: string;
  source?: string;
  type: string;
}

export interface UiPredictionBand {
  calibrationState: string;
  claimStrength: string;
  confidence: string;
  finishPercentileBand: {
    median: number;
    n: number;
    p25: number;
    p75: number;
  };
  modelPolicy: string;
  scorecardRef: string;
  target: string;
  top10Policy: string;
}

export interface UiTop10PathItem {
  actionableRead: string;
  currentState: string;
  factor: string;
  whyItMatters: string;
}

export interface UiAnalogRace {
  analogType: string;
  analogyBasis: string;
  confidence: string;
  finishPercentile?: number | null;
  finishPosition?: number | null;
  historicalOutcomePolicy?: string;
  positionGain?: number | null;
  raceLabel: string;
  seasonYear?: number | null;
  sessionId: string;
  startPosition?: number | null;
  trackName: string;
  trackType: string;
}

export interface UiUpcomingPrepEvent {
  sourcePayload: string;
  contextPackRef: {
    bytes: number;
    eventId: string;
    id: string;
    modifiedAt: string;
    path: string;
    sha256: string;
    sourceRefs: string[];
    type: 'upcoming_event';
  };
  eventId: string;
  eventName: string;
  /** The WEEKEND's first day (practice/qualifying can run here). Never the
   *  race date — render race-day copy from raceDate. */
  eventStartDate: string;
  /** The race session's own local date from the canonical schedule (e.g. the
   *  Sunday of a Saturday-start weekend). Null when no race session is
   *  scheduled yet; consumers fall back to eventStartDate. */
  raceDate?: string | null;
  trackName: string;
  trackType: string;
  trackLengthMi: number | null;
  cornerCount: number | null;
  sameTrack: {
    raceCount: number | null;
    avgFinish: number | null;
    avgGain: number | null;
    top10RatePct: number | null;
  };
  trackTypeHistory: {
    raceCount: number | null;
    avgFinish: number | null;
    avgGain: number | null;
    finishPercentileMedian?: number | null;
    top10RatePct: number | null;
  };
  predictionBand: UiPredictionBand;
  top10Path: UiTop10PathItem[];
  analogRaces: UiAnalogRace[];
  chartSpecs: UiChartSpec[];
  weatherState: string;
  sourceState: string;
}

export interface UiNextEventPrepRace {
  sessionId: string;
  raceLabel: string;
  seasonYear: number | null;
  trackName: string;
  sameTrack: boolean;
  startPosition: number | null;
  finishPosition: number | null;
  positionGain: number | null;
  finishPercentile: number | null;
  officialStatus: string | null;
  fieldSize: number | null;
}

export interface UiNextEventPrepFridayRow {
  sessionId: string;
  raceLabel: string;
  seasonYear: number | null;
  trackName: string;
  sameTrack: boolean;
  bestPracticeRank: number | null;
  bestQualifyingRank: number | null;
  raceStart: number | null;
  raceFinish: number | null;
  officialStatus: string | null;
  practiceFieldMedian: number | null;
}

export interface UiNextEventPrep {
  eventId: string;
  trackType: string;
  trackName: string;
  races: UiNextEventPrepRace[];
  raceSummary: {
    raceCount: number;
    movedForwardCount: number;
    cleanRaceCount: number;
    cleanAvgFinish: number | null;
    cleanAvgGain: number | null;
    cleanTop10Count: number;
    nonRunningStatuses: Array<{ sessionId: string; officialStatus: string | null }>;
  };
  fridaySignal: UiNextEventPrepFridayRow[];
  fridaySummary: {
    weekendCount: number;
    finishBeatBestPractice: number;
    finishMatchedBestPractice: number;
    medianPositionsBetter: number | null;
  };
  sourceState: string;
  caveats: string[];
}

export interface UiStandingsEntry {
  carNo: string;
  driverName: string;
  teamName: string | null;
  points: number;
  isBryce: boolean;
  pointsRankInCapture: number;
  headToHead: {
    racesTogether: number | null;
    bryceAhead: number | null;
    bryceBehind: number | null;
  } | null;
}

export type UiStandingsSnapshot =
  | { available: false; reason: string }
  | {
      available: true;
      capturedAt: string;
      capturePath: string;
      sessionKey: string;
      eventName: string | null;
      sessionName: string | null;
      seriesGuard: { series: string | null; sessionType: string | null; ok: boolean };
      roundsCompleted: number;
      racesRemaining: number;
      bryce: { carNo: string; points: number; pointsRankInCapture: number };
      entries: UiStandingsEntry[];
      sourceState: string;
      caveats: string[];
    };

export interface UiLiveFixture {
  schemaVersion: 'live-readiness.v1';
  checkedAt: string;
  variant?: 'base' | 'no_bryce_archive_ready' | 'no_bryce_archive_missing' | 'replay_empty' | 'replay_repeated_cold';
  state: 'ready' | 'pre_session' | 'degraded' | 'wrong_series' | 'stale' | 'blocked';
  severity: 'green' | 'amber' | 'red';
  reason: string;
  raceWeekend: Record<string, unknown>;
  liveTiming: Record<string, unknown>;
  bryce: Record<string, unknown>;
  points: Record<string, unknown>;
  weather: Record<string, unknown>;
  replay: Record<string, unknown>;
  sources: Record<string, unknown>;
  gates: Array<Record<string, unknown>>;
}

export interface UiRaceStoryRef {
  sessionId: string;
  id: string;
  type: 'race_story';
  path: string;
  bytes: number;
  modifiedAt: string;
  sha256: string;
}

/** Per-race per-lap section observation pack ref (Brief H — Section
 *  Intelligence). venueName/seasonYear ride on the ref so venue-level views
 *  (YoY shapes) can find sibling visits without loading every pack. */
export interface UiSectionLapRef {
  sessionId: string;
  id: string;
  type: 'section_laps';
  venueName: string;
  seasonYear: number | null;
  path: string;
  bytes: number;
  modifiedAt: string;
  sha256: string;
}

export interface UiPassMarkRef {
  sessionId: string;
  id: string;
  type: 'pass_marks';
  venueName: string;
  seasonYear: number | null;
  path: string;
  bytes: number;
  modifiedAt: string;
  sha256: string;
}

export interface UiSeasonIndexRow {
  sessionId: string;
  raceLabel: string;
  seasonYear: number | null;
  roundIndex: number | null;
  eventStartDate: string | null;
  /** The race's own day; eventStartDate is the weekend's first day and differs
   *  on most races. Reader-facing dates prefer this. */
  raceDate: string | null;
  trackName: string | null;
  trackType: string | null;
  startPosition: number | null;
  finishPosition: number | null;
  points: number | null;
  cumulativePoints: number | null;
  standingRank: number | null;
  officialStatus: string | null;
  pointsBehindLeader: number | null;
  leaderDriver: string | null;
}

export interface UiDebriefSeed {
  label: string;
  sessionId: string;
  raceLabel: string;
  seasonYear: number | null;
  track: {
    name: string;
    type: string;
  };
  result: Record<string, number | null>;
  analysis: Record<string, string | number | null>;
  lapStory: Record<string, string | number | null> | null;
  incidentPenalty: Record<string, string | number | null> | null;
  teamContext: Record<string, string | number | null> | null;
  sourceState: string;
  confidence: string;
  caveat: string;
  sourceRefs: UiSourceRef[];
}

/* ---------- venue dossier: this place, other years ---------- */

/** Per-visit near-track conditions. Source-agnostic by design (adapter-contract
 *  law): v1 is Open-Meteo modeled reanalysis; v2 can slot in lake-derived
 *  trackside messages by changing `source`/`sourceType`/`confidence` with no UI
 *  rework. `official` stays false — weather is never presented as official
 *  series weather or track temperature. */
export interface UiVenueDossierConditions {
  observedAt: string | null;
  ambientTempC: number | null;
  ambientTempF: number | null;
  apparentTempC: number | null;
  humidityPct: number | null;
  windSpeedKph: number | null;
  windSpeedMph: number | null;
  windGustKph: number | null;
  windGustMph: number | null;
  windDirectionDeg: number | null;
  windCardinal: string | null;
  sky: string | null;
  wetDry: string | null;
  source: string;
  sourceType: 'modeled_reanalysis' | 'observed_station' | 'trackside_official';
  official: false;
  confidence: string;
  caveat: string;
}

/** A visit measured against Bryce's previous INDY NXT race at the same venue.
 *  A delta is a fact about the day, never a verdict on the drive. */
export interface UiVenueDossierDelta {
  priorSeasonYear: number;
  priorSessionId: string;
  priorRaceLabel: string;
  finishDelta: number | null;
  gridDelta: number | null;
  tempDeltaF: number | null;
  humidityDeltaPct: number | null;
  windSpeedDeltaMph: number | null;
  windDirectionFrom: string | null;
  windDirectionTo: string | null;
  windSwung: boolean;
}

export interface UiVenueDossierVisit {
  sessionId: string;
  seasonYear: number;
  raceInYearIndex: number | null;
  raceLabel: string;
  raceHref: string;
  eventStartDate: string | null;
  result: {
    startPosition: number | null;
    finishPosition: number | null;
    gain: number | null;
    finishPercentile: number | null;
    fieldSize: number | null;
    officialStatus: string | null;
    points: number | null;
  };
  conditions: UiVenueDossierConditions | null;
  deltaVsPrior: UiVenueDossierDelta | null;
}

export interface UiVenueDossierScheduledSession {
  sessionId: string;
  sessionType: string;
  sessionName: string | null;
  scheduledStart: string | null;
  timezone: string | null;
  status: string | null;
}

export interface UiVenueDossierVenue {
  venueId: string;
  trackName: string;
  trackSlug: string | null;
  trackType: string | null;
  drivingDirection: string | null;
  lengthMi: number | null;
  cornerCount: number | null;
  geo: {
    oriented: boolean;
    northOffsetDeg: number | null;
    note: string;
  };
  visits: UiVenueDossierVisit[];
  visitYears: number[];
  upcoming: {
    eventId: string;
    eventName: string;
    eventStartDate: string | null;
    scheduledSessions: UiVenueDossierScheduledSession[];
  } | null;
}

export interface UiVenueDossier {
  schemaVersion: 'brycecast.venueDossier.v1';
  title: string;
  readiness: string;
  venues: UiVenueDossierVenue[];
  venueCount: number;
  caveats: string[];
  sourceRefs: UiSourceRef[];
}

export interface UiDataPackageArtifacts {
  stableArtifacts: Array<Record<string, string>>;
  exploratoryOrDeferred: Array<Record<string, string>>;
  missingBackendContracts: string[];
  uiFixtureCoverage: string[];
}

export interface UiDataPackage {
  schemaVersion: 'brycecast.uiDataPackage.v1';
  generatedAt: string;
  asOfDate: string;
  baselineCommit: string;
  sourceInventory: Record<string, { path: string; bytes: number; modifiedAt: string; sha256: string }> & {
    /** Quali & Practice Lab run-by-run pack (Brief M), integrity-registered
     *  (id + type + raw-byte sha256). Null when the package predates the lane. */
    qualiLabContextPack?: { id: string; type: string; path: string; bytes: number; modifiedAt: string; sha256: string } | null;
  };
  packageRules: string[];
  screens: {
    upcomingPrep: {
      title: string;
      readiness: string;
      nextVenue?: string;
      events: UiUpcomingPrepEvent[];
      nextEventPrep: UiNextEventPrep | null;
      standingsSnapshot: UiStandingsSnapshot;
      runtimeApiRequirements: string[];
      caveats: string[];
      sourceRefs: UiSourceRef[];
    };
    liveCompanionFixtures: {
      title: string;
      requiredStates: UiLiveFixture['state'][];
      requiredVariants: Array<NonNullable<UiLiveFixture['variant']>>;
      fixtures: UiLiveFixture[];
      caveats: string[];
      sourceRefs: UiSourceRef[];
    };
    raceDebrief: {
      title: string;
      readiness: string;
      featuredDebriefs: UiDebriefSeed[];
      raceStoryRefs: UiRaceStoryRef[];
      sectionLapRefs: UiSectionLapRef[];
      passMarkRefs: UiPassMarkRef[];
      seasonIndex: UiSeasonIndexRow[];
      chartFamilies: string[];
      caveats: string[];
      sourceRefs: UiSourceRef[];
    };
    careerLab: {
      title: string;
      readiness: string;
      /** Integrity ref for the GB3 depth-layer pack — the loader verifies
       *  sha256 + id against this and fails closed (the raceStory pattern). */
      gb3DeepDiveRef?: {
        id: string;
        type: 'gb3_deep_dive';
        path: string;
        bytes: number;
        modifiedAt: string;
        sha256: string;
      } | null;
      /** Integrity ref for the Formula Ford lap-shape pack — same fail-closed
       *  loader contract as the GB3 ref. */
      formulaFordLapShapeRef?: {
        id: string;
        type: 'formula_ford_lap_shape';
        path: string;
        bytes: number;
        modifiedAt: string;
        sha256: string;
      } | null;
      /** Integrity ref for the IMSA Daytona stint/co-driver pack — same
       *  fail-closed loader contract, closing the audit-flagged unchecked
       *  direct import. */
      imsaStintRef?: {
        id: string;
        type: 'imsa_daytona_stint';
        path: string;
        bytes: number;
        modifiedAt: string;
        sha256: string;
      } | null;
      /** Per series. avgFinishPercentile is (field - place + 1) / field and counts him in
       *  his own field; avgFieldBeatenPct is the mean share of the OTHER cars he finished
       *  ahead of, (field - place) / (field - 1), in percent: the "beat N%" figure. */
      seriesSummary: Array<Record<string, string | number | null>>;
      parityBySeries: Record<string, Array<Record<string, string | number | null>>>;
      /** Per classified race. raceDate is the race's own day (the meeting's eventStartDate can
       *  be a Friday for a Sunday race); fieldBeatenShare is (field - place) / (field - 1),
       *  0 to 1, the share of the other cars he beat; finishPercentile counts him. */
      resultConversion: Array<Record<string, string | number | null>>;
      resultConversionSample: Array<Record<string, string | number | null>>;
      /** Races he entered with no classified finish (DNS, DNF, DSQ), from the A2 miles ledger. */
      unclassifiedRaces?: UiUnclassifiedRace[];
      moments: UiCareerMoment[];
      headToHead: UiCareerRival[];
      lapPositionMix: UiSeasonLapMix[];
      seasonCampaigns: UiSeasonCampaigns;
      smallSeriesStories: UiSmallSeriesStories;
      restarts: UiRestartReport;
      qualifyingLayer: UiQualifyingLayer;
      cautionAtlas: UiCautionAtlas;
      atlas: UiCareerAtlas;
      /** Every race of the record, INDY NXT included, keyed by sessionId. */
      raceWeather: Record<string, UiRaceWeather>;
      raceWeatherSummary: UiRaceWeatherSummary;
      lifeStats: UiCareerLifeStats;
      caveats: string[];
      sourceRefs: UiSourceRef[];
    };
    venueDossier: UiVenueDossier;
    sourceOps: {
      title: string;
      validation: Record<string, unknown>;
      ingestion: Record<string, unknown>;
      coverage: Record<string, unknown>;
      historyStanding: Record<string, unknown>;
      sourceFamilyAudit: Array<Record<string, string>>;
      caveats: string[];
      sourceRefs: UiSourceRef[];
    };
  };
  uiReadyArtifacts: UiDataPackageArtifacts;
}

/** Back-compat alias for pre-roll-forward call sites. */
export type UiRoadAmericaPrepEvent = UiUpcomingPrepEvent;

export const uiDataPackage = uiDataPackageJson as unknown as UiDataPackage;

export const getLiveReadinessFixture = (state: UiLiveFixture['state'], variant: NonNullable<UiLiveFixture['variant']> = 'base'): UiLiveFixture | null =>
  uiDataPackage.screens.liveCompanionFixtures.fixtures.find((fixture) => fixture.state === state && (fixture.variant ?? 'base') === variant) ?? null;
