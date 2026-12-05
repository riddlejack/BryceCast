import { Gauge } from 'lucide-react';
import { Card, SourcePill, Stat } from './components';
import { formatWind, windCardinal } from './format';
import { useApiJson } from './useApiJson';

/* ---------- session weather, recorded minute by minute ----------
 *  What the weather recorder (scripts/weather-recorder.mjs) is reading right now
 *  for the session in progress: track, air, wind and rain, each with where it
 *  came from and how old it is. The recorder writes /api/weather/now once a
 *  minute; the API re-ages it on every request, so a stopped recorder shows up
 *  as stale here rather than as a reading that never gets older.
 *  Renders nothing when no session is recording. */

export interface NowReading {
  value: number;
  src: string;
  tier: string;
  observedAt: string | null;
  ageS: number | null;
  stale: boolean;
  station?: string;
  rhPct?: number | null;
  dewC?: number | null;
  dirDeg?: number | null;
  gustKph?: number | null;
  minC?: number | null;
  maxC?: number | null;
  sensorsLive?: number | null;
  forcing?: string;
  note?: string;
}

export interface WeatherNow {
  schema: string;
  active: boolean;
  available?: boolean;
  generatedAt?: string;
  recorderAgeS?: number | null;
  recorderStale?: boolean;
  session?: {
    sessionId: string;
    eventName: string | null;
    sessionName: string | null;
    trackName: string;
    inSession: boolean;
    minutesRecorded: number;
    windowStart: string;
    windowEnd: string;
  };
  readings?: {
    track: NowReading | null;
    air: NowReading | null;
    wind: NowReading | null;
    rain: {
      reported: (Omit<NowReading, 'value'> & { raining: boolean | null; wx: string | null }) | null;
      modeled: { mmPerHour: number; src: string; ageS: number | null; stale: boolean } | null;
      /** NOAA MRMS radar over the circuit: the newest two-minute scan's mean rate over the track's cells. */
      radar?: {
        mmPerHour: number | null;
        maxMmPerHour: number | null;
        status: string;
        src: string;
        tier: string;
        observedAt: string;
        ageS: number | null;
        stale: boolean;
      } | null;
    } | null;
  };
  stations?: { id: string; name: string; distanceKm: number }[];
  minuteUrl?: string;
}

export const useSessionWeatherNow = (refreshMs = 60_000) => useApiJson<WeatherNow>('/api/weather/now', refreshMs);

const toF = (c: number) => Math.round((c * 9) / 5 + 32);
const toMph = (kph: number) => Math.round(kph / 1.609344);

export const ageText = (ageS: number | null | undefined): string | null => {
  if (ageS === null || ageS === undefined) return null;
  const minutes = Math.round(ageS / 60);
  // no-break spaces: an age wraps as one piece, never "12 / min ago"
  if (minutes < 1) return 'just\u00a0now';
  if (minutes < 60) return `${minutes}\u00a0min\u00a0ago`;
  return `${Math.round(minutes / 60)}h\u00a0ago`;
};

/** "BNA airport · 12 min ago", "trackside sensors · just now", "surface model". */
export const sourceText = (reading: Pick<NowReading, 'src' | 'tier' | 'ageS' | 'station'> | null): string | null => {
  if (!reading) return null;
  const age = ageText(reading.ageS);
  if (reading.tier === 'modeled_physics') return 'surface model';
  if (reading.tier === 'modeled_nwp') return age ? `HRRR model · ${age}` : 'HRRR model';
  if (reading.tier === 'measured_trackside') return age ? `trackside · ${age}` : 'trackside';
  if (reading.tier === 'measured_radar') return age ? `radar over the track · ${age}` : 'radar over the track';
  const station = reading.station ?? reading.src.replace(/^asos_/, '').replace(/_(metar|1min)$/, '');
  return age ? `${station} airport · ${age}` : `${station} airport`;
};

const Note = ({ text, stale }: { text: string | null; stale: boolean }) =>
  text ? (
    <span style={stale ? { color: 'var(--status-warn)' } : undefined}>
      {text}
      {stale ? ' · stale' : ''}
    </span>
  ) : null;

export const SessionWeatherCard = ({ data }: { data: WeatherNow | null }) => {
  if (!data || !data.active || !data.readings || !data.session) return null;
  const { track, air, wind, rain } = data.readings;
  const session = data.session;
  const modeledTrack = track?.tier === 'modeled_physics';
  const recorderStale = Boolean(data.recorderStale);
  const reported = rain?.reported ?? null;
  // radar over the circuit when a recent scan has a value; else the airport's present weather
  const radar = rain?.radar && !rain.radar.stale && rain.radar.mmPerHour != null ? rain.radar : null;
  const rainValue = radar
    ? (radar.mmPerHour ?? 0) >= 0.1
      ? `${(radar.mmPerHour ?? 0).toFixed(1)} mm/h`
      : 'none'
    : reported?.raining
      ? 'rain'
      : reported
        ? 'none'
        : '—';
  const header = (
    <>
      <Gauge size={15} aria-hidden />
      Session weather
    </>
  );
  const stationLine = (data.stations ?? []).map((station) => `${station.id} ${Math.round(station.distanceKm)} km`).join(', ');
  const sourcePill = (
    <SourcePill
      title="Session weather"
      entries={[
        {
          label: `Airport reports: ${stationLine || 'the nearest stations'} (METAR via the Iowa Environmental Mesonet)`,
          note: 'Air, dew point, wind and present weather. A report reaches us about 11 minutes after it is taken; the age beside each value says how old it is.'
        },
        {
          label: 'NOAA MRMS radar over the circuit (via AWS Open Data)',
          note: 'Rain rate over the track every two minutes, the mean of the 1 km radar cells the circuit passes through. A scan reaches us about three minutes after it is taken. An estimate from radar, not a gauge.'
        },
        {
          label: 'NOAA HRRR model at the track, 15-minute output (Open-Meteo, CC BY 4.0)',
          note: 'Sun, cloud and rain rate, and the minutes between airport reports.'
        },
        {
          label: 'Track temperature',
          note: modeledTrack
            ? "A surface energy-balance model of the asphalt, driven by the airport and HRRR and calibrated against the track's sensors from 2024-25. INDYCAR's track-surface sensors are not on a public feed."
            : 'The median of the live track-surface sensors in the timing feed.'
        },
        ...(data.minuteUrl ? [{ label: 'Every minute recorded so far', path: data.minuteUrl }] : [])
      ]}
      caveats={['Airport, radar and model values, not official INDY NXT weather.']}
    />
  );
  return (
    <Card className="card--flex" title={header} action={sourcePill}>
      <div className="caption" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 6 }}>
        <span>{session.inSession ? 'On track now' : 'Recording'}</span>
        <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>
          · {[session.sessionName, session.trackName].filter(Boolean).join(', ')}
        </span>
        {recorderStale ? (
          <span style={{ color: 'var(--status-warn)', fontWeight: 400 }}>· recorder last wrote {ageText(data.recorderAgeS) ?? 'a while ago'}</span>
        ) : null}
      </div>
      <div className="weather-stats weather-stats--session">
        <Stat
          label={modeledTrack ? 'Track (modeled)' : 'Track'}
          value={<span className="tnum">{track ? `${toF(track.value)}°F` : '—'}</span>}
          note={
            track ? (
              <Note
                text={
                  !modeledTrack && track.minC != null && track.maxC != null
                    ? `${toF(track.minC)}–${toF(track.maxC)}°F · ${sourceText(track)}`
                    : sourceText(track)
                }
                stale={track.stale}
              />
            ) : null
          }
        />
        <Stat
          label="Air"
          value={<span className="tnum">{air ? `${toF(air.value)}°F` : '—'}</span>}
          note={air ? <Note text={[air.rhPct != null ? `${Math.round(air.rhPct)}% humidity` : null, sourceText(air)].filter(Boolean).join(' · ')} stale={air.stale} /> : null}
        />
        <Stat
          label="Wind"
          value={
            <span className="tnum">
              {wind ? formatWind(toMph(wind.value), toMph(wind.value) === 0 ? null : windCardinal(wind.dirDeg ?? null)) : '—'}
            </span>
          }
          note={
            wind ? (
              <Note text={[wind.gustKph ? `gusts ${toMph(wind.gustKph)} mph` : null, sourceText(wind)].filter(Boolean).join(' · ')} stale={wind.stale} />
            ) : null
          }
        />
        <Stat
          label="Rain"
          value={<span style={{ fontSize: 17 }}>{rainValue}</span>}
          note={
            radar ? (
              <Note
                text={[
                  radar.maxMmPerHour != null && radar.maxMmPerHour >= 0.1 && radar.maxMmPerHour > (radar.mmPerHour ?? 0) + 0.05
                    ? `up to ${radar.maxMmPerHour.toFixed(1)}`
                    : null,
                  sourceText(radar),
                  reported?.wx ? `${reported.wx} at the airport` : null
                ]
                  .filter(Boolean)
                  .join(' · ')}
                stale={false}
              />
            ) : reported ? (
              <Note
                text={[
                  reported.wx ? reported.wx : null,
                  sourceText(reported),
                  rain?.modeled && rain.modeled.mmPerHour > 0 ? `model ${rain.modeled.mmPerHour} mm/h` : null
                ]
                  .filter(Boolean)
                  .join(' · ')}
                stale={reported.stale}
              />
            ) : null
          }
        />
      </div>
      <p className="card__footnote" style={{ marginTop: 'auto', paddingTop: 12, fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Recorded every minute from an hour before the start{session.minutesRecorded ? ` · ${session.minutesRecorded} minutes so far` : ''}.
      </p>
    </Card>
  );
};
