import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isKnownVenue, venueName, venueShort as siteVenueShort } from '../app/venueNames';
import { CloudSun, ExternalLink, MapPin, Route, Tv } from 'lucide-react';
import { trackOutlineFor } from '../assets/tracks';
import { Card, Countdown, HeroPanel, SourcePill, Stat, Unavailable } from '../app/components';
import { ChartTipCard, chartFont, focusFade, inkConnector, useMeasuredWidth, PointerOpen, PointerWord, type ChartTip } from '../app/charts';
import { TrackArt } from '../app/trackArt';
import { asNumber, asString, formatClock, formatDate, formatGain, formatNumber, formatWind, ordinal, shortVenue, trackTypeLabel } from '../app/format';
import { restartBaselineSentence, restartThinVenueNote } from '../data/restartBaseline';
import { FactDelta } from '../app/weatherGlyphs';
import { currentWindPill, observedAgoLabel, useEventWeather, type EventWeather } from '../app/useEventWeather';
import { SessionWeatherCard, useSessionWeatherNow } from '../app/sessionWeather';
import { Link, useRouter } from '../app/router';
import { useTapPreview } from '../app/tapPreview';
import { useApiJson } from '../app/useApiJson';
import { normalizedName, useNextSession } from '../app/useNextSession';
import {
  daysUntil,
  getNextEventPrep,
  getPrepScreen,
  getStandingsSnapshot,
  getUpcomingEvents,
  raceDayOf,
  type UpcomingPrepEvent
} from '../data/upcoming';
import {
  uiDataPackage,
  type UiCautionByVenue,
  type UiCautionEvent,
  type UiNextEventPrep,
  type UiNextEventPrepRace,
  type UiStandingsSnapshot,
  type UiVenueDossierVenue,
  type UiVenueDossierVisit
} from '../data/uiDataPackage';
import { getVenueByTrackName, getVenueDossier } from '../data/venueDossier';
import { causeFacts, causeMajority, orderedCauses } from '../data/cautionCause';
import { isBryceCastCaptureTier, priorYearReplaysAtVenue, replayProvenance } from '../data/replayAvailable';
import { loadDebriefArchive } from '../data/debriefArchive';
import { ReplayAffordance, priorYearTitle, useReplayCatalog } from './replayAffordance';
import { VenueSectionSuite, useVenueSectionData } from './sectionIntelligence';
import { HeatTrack, OffSeasonRaceWeek } from './offseason';

type Row = Record<string, unknown>;

/** Compact venue names for chart row labels; falls back to shortVenue. Road/
 *  street venues whose official names carry a mid-string sponsor or descriptor
 *  (so shortVenue's trailing-suffix trim can't reach it) are named here the way
 *  the race archive reads them. */
const venueShortNames: Record<string, string> = {};

const venueShort = (trackName: string): string => (isKnownVenue(trackName) ? siteVenueShort(trackName) : venueShortNames[trackName] ?? shortVenue(trackName));

/** One race's row label: the two-digit season tick + its short venue name. Shared
 *  by the chart's rendered label and the gutter-width measurement so they can
 *  never disagree (a fixed gutter with right-anchored text was clipping long road-
 *  course names off the SVG's left edge). */
const conversionRowLabel = (race: UiNextEventPrepRace): string => {
  const seasonShort = race.seasonYear !== null ? `’${String(race.seasonYear).slice(2)}` : '';
  return `${seasonShort} ${venueShort(race.trackName)}`.trim();
};

/** Session ids with a race-debrief page, shared by every module that links out. */
const useDebriefIds = (): Set<string> => {
  const [ids, setIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    loadDebriefArchive()
      .then((archive) => setIds(new Set(archive.map((entry) => entry.pack.sessionId))))
      .catch(() => setIds(new Set()));
  }, []);
  return ids;
};

/* ---------- the oval story: every start→finish, one row per race ---------- */

const positionDomain = (races: UiNextEventPrepRace[]): number => {
  const worst = Math.max(...races.flatMap((race) => [race.startPosition ?? 1, race.finishPosition ?? 1]));
  return Math.max(worst + 1, 12);
};

const ConversionChart = ({ prep, debriefIds }: { prep: UiNextEventPrep; debriefIds: Set<string> }) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const { navigate } = useRouter();
  const [hovered, setHovered] = useState<string | null>(null);
  const [tip, setTip] = useState<ChartTip | null>(null);
  const tap = useTapPreview();
  const races = prep.races;
  /* The gutter grows to the longest label so right-anchored names never spill off
     the SVG's left edge. Short oval labels keep their established width (the floor);
     long road-course names widen it, capped so the dumbbell plot always survives. */
  const labelFloor = width < 480 ? 86 : 118;
  const labelCap = Math.round(width * (width < 480 ? 0.52 : 0.44));
  const longestLabelChars = races.reduce((max, race) => Math.max(max, Array.from(conversionRowLabel(race)).length), 0);
  const labelWidth = Math.min(Math.max(labelFloor, Math.ceil(longestLabelChars * 5.9 + 8)), labelCap);
  const rowHeight = 30;
  const axisHeight = 20;
  const plotLeft = labelWidth + 6;
  const plotWidth = Math.max(width - plotLeft - 14, 60);
  const maxPosition = positionDomain(races);
  const x = (position: number) => plotLeft + ((position - 1) / (maxPosition - 1)) * plotWidth;
  const height = axisHeight + races.length * rowHeight + 6;
  const ticks = [1, 5, 10, 15, 20].filter((tick) => tick <= maxPosition);

  const leave = () => {
    setHovered(null);
    setTip(null);
  };

  return (
    <div ref={ref} style={{ width: '100%', position: 'relative' }}>
      {width > 0 ? (
        <svg width={width} height={height} role="img" aria-label="Start to finish, every INDY NXT oval race">
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={x(tick)} x2={x(tick)} y1={axisHeight - 4} y2={height - 4} stroke="var(--grid-hairline)" />
              <text
                x={x(tick)}
                y={axisHeight - 9}
                textAnchor="middle"
                fill="var(--ink-muted)"
                fontFamily={chartFont}
                fontSize={12}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                P{tick}
              </text>
            </g>
          ))}
          {races.map((race, index) => {
            const rowTop = axisHeight + index * rowHeight;
            const y = rowTop + rowHeight / 2;
            const start = race.startPosition;
            const finish = race.finishPosition;
            if (start === null || finish === null) return null;
            const clean = race.officialStatus === 'running';
            const linked = debriefIds.has(race.sessionId);
            const isHovered = hovered === race.sessionId;
            const rowLabel = conversionRowLabel(race);
            /* The gold finish tag normally sits left of the dot for a gained/held
               finish. On a narrow chart a near-front finish (P3) would push that
               tag back into the label gutter, so flip it to the dot's right when
               the left side has no clear room — never over the venue label. */
            const finishTagLeft = finish <= start && x(finish) - 10 - 16 >= plotLeft;
            return (
              <g
                key={race.sessionId}
                style={{ opacity: hovered !== null && !isHovered ? focusFade : 1, transition: 'opacity 150ms ease', cursor: linked ? 'pointer' : 'default' }}
                {...tap.target(race.sessionId, {
                  show: () => {
                    setHovered(race.sessionId);
                    setTip({
                      x: x(finish),
                      y: rowTop + 4,
                      under: rowTop + rowHeight,
                      title: rowLabel,
                      detail: `started P${start} · finished P${finish}${clean ? '' : ` · ${race.officialStatus}`}`,
                      action: linked ? 'open the race page' : null
                    });
                  },
                  hide: leave,
                  open: linked ? () => navigate(`/races/${encodeURIComponent(race.sessionId)}`) : null
                })}
              >
                <rect x={0} y={rowTop} width={width} height={rowHeight} fill="transparent" />
                <text
                  x={labelWidth}
                  y={y}
                  textAnchor="end"
                  dominantBaseline="middle"
                  fill={race.sameTrack || isHovered ? 'var(--ink-primary)' : 'var(--ink-secondary)'}
                  fontFamily={chartFont}
                  fontSize={12}
                  fontWeight={race.sameTrack || isHovered ? 620 : 460}
                >
                  {rowLabel}
                </text>
                <line
                  x1={x(start)}
                  x2={x(finish)}
                  y1={y}
                  y2={y}
                  stroke={clean ? (isHovered ? 'var(--ink-primary)' : inkConnector) : 'var(--hairline)'}
                  strokeWidth={2}
                  strokeDasharray={clean ? undefined : '3 4'}
                  strokeLinecap="round"
                />
                <circle cx={x(start)} cy={y} r={4} fill="var(--surface-1)" stroke={clean ? 'rgba(29,29,31,0.5)' : 'var(--hairline)'} strokeWidth={1.6} />
                <circle
                  cx={x(finish)}
                  cy={y}
                  r={4.6}
                  fill={clean ? (race.sameTrack ? 'var(--bryce)' : 'var(--ink-primary)') : 'var(--surface-1)'}
                  stroke={clean ? (race.sameTrack ? 'var(--bryce)' : 'var(--ink-primary)') : 'var(--ink-muted)'}
                  strokeWidth={1.6}
                />
                {race.sameTrack ? (
                  <text
                    x={x(finish) + (finishTagLeft ? -10 : 10)}
                    y={y}
                    textAnchor={finishTagLeft ? 'end' : 'start'}
                    dominantBaseline="middle"
                    fill="var(--ink-primary)"
                    fontFamily={chartFont}
                    fontSize={12}
                    fontWeight={640}
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    P{finish}
                  </text>
                ) : null}
                {!clean ? (
                  <text
                    x={x(Math.max(start, finish)) + 6}
                    y={y - 11}
                    textAnchor="end"
                    fill="var(--ink-muted)"
                    fontFamily={chartFont}
                    fontSize={12}
                  >
                    {race.officialStatus}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}
      {tip ? <ChartTipCard tip={tip} width={width} tap={tap} /> : null}
    </div>
  );
};

const OvalStory = ({ prep, trackTypeName, debriefIds }: { prep: UiNextEventPrep; trackTypeName: string; debriefIds: Set<string> }) => {
  const summary = prep.raceSummary;
  const anyLinked = prep.races.some((race) => debriefIds.has(race.sessionId));
  const gainText =
    summary.cleanAvgGain !== null && summary.cleanAvgGain > 0 ? `+${formatNumber(summary.cleanAvgGain)}` : formatNumber(summary.cleanAvgGain);
  return (
    <Card
      title={`Every ${trackTypeName.toLowerCase()}, start to finish`}
      action={
        <SourcePill
          title={`Bryce's INDY NXT ${trackTypeName.toLowerCase()} record`}
          entries={[
            {
              label: 'Race debrief scores · start/finish rows',
              path: 'analysis/indy-nxt-discovery/output/deep_dive/tables/race_debrief_scores.csv',
              note: 'Start and finish for every Bryce INDY NXT race on this track type.'
            },
            {
              label: 'Official result status',
              path: 'data/career/career.dataset.json',
              note: 'Result status from official session results labels the non-running race.'
            }
          ]}
          caveats={prep.caveats}
        />
      }
    >
      <p style={{ margin: '0 0 4px', fontSize: 13.5, color: 'var(--ink-secondary)', maxWidth: '62ch' }}>
        {summary.raceCount} starts. He finished ahead of where he started in {summary.movedForwardCount} of them
        {summary.nonRunningStatuses.length === 1 ? '; the exception was a mechanical retirement, not pace' : ''}.
      </p>
      <p className="caption caption--secondary" style={{ margin: '0 0 10px' }}>
        ○ started · ● finished · gold marks {venueShort(prep.trackName)}
      </p>
      <ConversionChart prep={prep} debriefIds={debriefIds} />
      <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--ink-secondary)' }}>
        When the car finished: average finish {formatNumber(summary.cleanAvgFinish)}, average gain {gainText}, top-10 in{' '}
        {summary.cleanTop10Count} of {summary.cleanRaceCount} · mechanical DNF shown dashed, excluded from these averages
        {anyLinked ? <> · <PointerOpen what="a race" then="for its full story" /></> : ''}.
      </p>
    </Card>
  );
};

/* ---------- his restart record at this venue (the prior) ---------- */

const restartMovePhrase = (net: number): string => (net > 0 ? `up ${net}` : net === 0 ? 'held even' : `back ${Math.abs(net)}`);

const restartCountWord = (value: number): string =>
  ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'][value] ?? String(value);

/** The quiet field-baseline line (Brief K v2): the typical restart place-swing
 *  across the whole field at this venue, so Bryce's numbers read against a norm.
 *  Falls back to the series-wide baseline when the venue's sample is too thin to
 *  headline (< 3 restarts), and states its own denominator per house law. */
const RestartBaselineLine = ({ trackName }: { trackName: string }) => {
  const report = uiDataPackage.screens.careerLab.restarts;
  const field = report.fieldBaseline;
  if (!field) return null;
  const target = trackName.trim().toLowerCase();
  const venueRow = (report.venueBaselines ?? []).find((row) => row.trackName.trim().toLowerCase() === target) ?? null;
  const stableVenue = venueRow && venueRow.stable ? venueRow : null;
  const sentence = restartBaselineSentence(stableVenue ?? field, stableVenue ? 'venue' : 'series');
  if (!sentence) return null;
  // A venue with some — but too few — covered restarts says why it reads the
  // series-wide norm instead of "here" (design review: honest thin-venue label).
  const thin =
    !stableVenue && venueRow && venueRow.restarts > 0 ? restartThinVenueNote(venueShort(trackName), venueRow.restarts) : null;
  return (
    <p style={{ margin: '10px 0 0', fontSize: 12, color: 'var(--ink-muted)' }}>
      {sentence}
      {thin ? ` · ${thin}` : ''}
    </p>
  );
};

/** "both times" / "every time" / "on three of five" — generalizes across venues
 *  without special-casing; a day with nothing to headline states the counts and
 *  lets the honest rows below carry the detail. */
const restartRecordPhrase = ({ gained, held, counted }: { gained: number; held: number; counted: number }): string => {
  const all = counted === 1 ? '' : counted === 2 ? ' both times' : ' every time';
  if (gained === counted) return `he gained ground${all || ' on it'}`;
  if (held === counted) return `he held his spot${all || ' on it'}`;
  const heldOrGained = gained + held;
  if (heldOrGained === counted) return `he held or gained ground${all || ' on it'}`;
  if (heldOrGained > 0) return `he held or gained ground on ${restartCountWord(heldOrGained)} of them`;
  return 'each one reads below, race by race';
};

const RestartPrior = ({ trackName }: { trackName: string }) => {
  const report = uiDataPackage.screens.careerLab.restarts;
  const target = trackName.trim().toLowerCase();
  const venueRaces = (report.byRace ?? []).filter((row) => row.trackName.trim().toLowerCase() === target);
  const counted = venueRaces.filter((row) => (row.bryceRestartsCounted ?? 0) > 0);
  if (counted.length === 0) {
    if (venueRaces.length === 0) return null; // no restart history at this venue — nothing to claim
    return (
      <Card title="His restart record here">
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
          His past {venueName(trackName)} visits had restarts, but his lap-chart line didn't reach them, so there is no restart read to show here yet.
        </p>
      </Card>
    );
  }

  const gained = counted.reduce((sum, row) => sum + (row.bryceGained ?? 0), 0);
  const held = counted.reduce((sum, row) => sum + (row.bryceHeld ?? 0), 0);
  const runCounted = counted.reduce((sum, row) => sum + (row.bryceRestartsCounted ?? 0), 0);
  const soleBest = counted.some((row) => row.soleBestInField);
  const visits = counted.length;
  const introLead = `${restartCountWord(visits)} visit${visits === 1 ? '' : 's'}, ${restartCountWord(runCounted)} restart${runCounted === 1 ? '' : 's'} here`;
  const intro = `${introLead.charAt(0).toUpperCase()}${introLead.slice(1)}: ${restartRecordPhrase({ gained, held, counted: runCounted })}`;

  return (
    <Card
      title="His restart record here"
      action={
        <SourcePill
          title={`Restarts at ${venueName(trackName)}`}
          entries={[
            {
              label: 'Restart report · per race',
              path: 'analysis/restart-report/output/tables/restart_by_race.csv',
              note: `Green-lap movement after each restart at ${venueName(trackName)}, Bryce against the full field.`
            },
            {
              label: 'Official caution summaries and lap chart',
              path: 'data/career/career.dataset.json',
              note: 'Restarts from the official caution summary; movement from the official lap chart (positions only).'
            }
          ]}
          caveats={report.caveats}
        />
      }
    >
      <p style={{ margin: '0 0 4px', fontSize: 13.5, color: 'var(--ink-secondary)', maxWidth: '62ch' }}>
        {intro}
        {soleBest ? ' · best in the field on one of those days' : ''}.
      </p>
      <RestartBaselineLine trackName={trackName} />
      <div className="stack" style={{ gap: 0, marginTop: 8 }}>
        {counted.map((row, index) => {
          const net = row.bryceNet ?? 0;
          const rankText =
            row.bryceRankInField !== null && row.fieldSizeRanked
              ? `${ordinal(row.bryceRankInField)} of ${row.fieldSizeRanked}`
              : '';
          const href = `/races/${encodeURIComponent(row.sessionId)}`;
          return (
            <Link
              key={row.sessionId}
              to={href}
              className="row"
              style={{
                gap: 12,
                alignItems: 'center',
                padding: '10px 0',
                borderTop: index === 0 ? 'none' : '1px solid rgba(0,0,0,0.06)',
                color: 'inherit',
                textDecoration: 'none'
              }}
            >
              <span className="tnum caption" style={{ flex: '0 0 46px' }}>
                {row.seasonYear ?? '—'}
              </span>
              <span style={{ flex: 1, fontSize: 13.5, color: 'var(--ink-primary)' }}>
                {restartMovePhrase(net)} across {row.bryceRestartsCounted} restart{row.bryceRestartsCounted === 1 ? '' : 's'}
              </span>
              {rankText ? (
                <span className="tnum" style={{ flex: '0 0 84px', textAlign: 'right', fontSize: 12, color: 'var(--ink-secondary)' }}>
                  {rankText}
                </span>
              ) : (
                <span style={{ flex: '0 0 84px' }} />
              )}
            </Link>
          );
        })}
      </div>
      <p style={{ margin: '12px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Net running order over the two green laps after each restart, against the full field. Positions, not lap times · <PointerWord mouse="click" touch="tap" /> a
        year for its race.
      </p>
    </Card>
  );
};

/* ---------- the caution atlas prior: where the yellows fall here ----------
 *  Brief J stage 1. A quiet, all-ink count of full-course cautions at the
 *  upcoming venue — how many per race, where in the race they fall, and the
 *  official cause on record. Descriptive only: no probabilities, no verdicts.
 *  Gold is absent by design — a caution is not a Bryce moment. */

const fmtCount = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(1));

const thirdWord: Record<string, string> = { opening: 'opening', middle: 'middle', final: 'final' };

/** "1 per race, both visits" / "2 per race median · 1–4 across his 4 visits". */
const cautionRatePhrase = (venue: UiCautionByVenue): string => {
  const races = venue.races ?? 0;
  const median = venue.medianPerRace ?? 0;
  const min = venue.minPerRace ?? 0;
  const max = venue.maxPerRace ?? 0;
  if (races === 1) {
    return `${fmtCount(venue.cautions ?? 0)} caution${(venue.cautions ?? 0) === 1 ? '' : 's'} his one visit here`;
  }
  if (min === max) {
    const spread = races === 2 ? 'both visits' : `all ${restartCountWord(races)} visits`;
    return `${fmtCount(min)} per race, ${spread}`;
  }
  return `${fmtCount(median)} per race median · ${min}–${max} across his ${restartCountWord(races)} visits`;
};

/** Only when a single third clearly leads; ties let the strip speak. */
const cautionThirdPhrase = (venue: UiCautionByVenue): string | null => {
  const dominant = venue.dominantThird;
  if (!dominant || !thirdWord[dominant]) return null;
  const total = venue.cautions ?? 0;
  const inThird = (venue[dominant as 'opening' | 'middle' | 'final'] ?? 0) as number;
  if (total === 0 || inThird === 0) return null;
  if (inThird === total) return `Every one fell in the ${thirdWord[dominant]} third.`;
  if (inThird > total / 2) return `Most fell in the ${thirdWord[dominant]} third (${restartCountWord(inThird)} of ${restartCountWord(total)}).`;
  return `The ${thirdWord[dominant]} third has seen the most (${restartCountWord(inThird)} of ${restartCountWord(total)}).`;
};

const cautionCausePhrase = (venue: UiCautionByVenue): string | null => {
  const ordered = orderedCauses(venue.categories ?? []);
  const total = venue.cautions ?? 0;
  if (ordered.length === 0 || total === 0) return null;
  if (ordered.length === 1) {
    const lead = total === 1 ? 'The one' : total === 2 ? 'Both' : 'Every one';
    return `${lead} for ${ordered[0].category.toLowerCase()}.`;
  }
  // "Most" only when a single cause is strictly more than half of all cautions;
  // a tie (2 contact · 2 mechanical) or a bare plurality just states the counts,
  // never a verdict (design review).
  const majority = causeMajority(ordered);
  if (majority) {
    return `Mostly ${majority.category.toLowerCase()} (${majority.count} of ${total}).`;
  }
  return `${causeFacts(ordered)}.`;
};

/** The strip: a race-distance axis (start → finish) with each caution a dot at
 *  the lap it flew, stacked where two land together. Third dividers guide the
 *  eye; all ink, no gold. Every dot is keyboard-focusable with an accessible
 *  label and a ≥24px target, and Enter/Space opens its race; the chronological
 *  list below carries the same year/lap/cause facts with no pointer required. */
type CautionMark = { event: UiCautionEvent; index: number; px: number; y: number };

const CautionStrip = ({
  events,
  debriefIds
}: {
  events: UiCautionEvent[];
  debriefIds: Set<string>;
}) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const { navigate } = useRouter();
  const [active, setActive] = useState<number | null>(null);
  const [tip, setTip] = useState<ChartTip | null>(null);
  const tap = useTapPreview();

  if (events.length === 0) return null;

  const padX = 18;
  const axisY = 46;
  const levelGap = 11;
  const dotR = 4;
  const hitR = 12; // ≥24px focus/touch target (design-review a11y minimum)
  const plotLeft = padX;
  const plotRight = Math.max(width - padX, plotLeft + 1);
  const x = (fraction: number) => plotLeft + Math.min(1, Math.max(0, fraction)) * (plotRight - plotLeft);

  // Stack coincident cautions upward so every dot stays reachable.
  const placed = events.filter((event) => event.lapFraction !== null);
  const orderedMarks = placed
    .map((event, index) => ({ event, index, px: x(event.lapFraction as number) }))
    .sort((a, b) => a.px - b.px);
  const levelLastPx: number[] = [];
  const marks: CautionMark[] = orderedMarks.map((entry) => {
    let level = 0;
    while (level < levelLastPx.length && entry.px - levelLastPx[level] < dotR * 2 + 3) level += 1;
    levelLastPx[level] = entry.px;
    return { ...entry, y: axisY - level * levelGap };
  });
  const topLevel = Math.max(0, ...marks.map((mark) => Math.round((axisY - mark.y) / levelGap)));
  const height = axisY + 26;
  const topPad = axisY - topLevel * levelGap - dotR - 4;

  // The chronological record, always visible — no hover or pointer required.
  const listed = events
    .filter((event) => event.startLap !== null)
    .slice()
    .sort((a, b) => (a.seasonYear ?? 0) - (b.seasonYear ?? 0) || (a.startLap ?? 0) - (b.startLap ?? 0));

  const clear = () => {
    setActive(null);
    setTip(null);
  };

  const focusMark = (mark: CautionMark) => {
    const { event } = mark;
    const seasonShort = event.seasonYear !== null ? `’${String(event.seasonYear).slice(2)}` : '';
    setActive(mark.index);
    setTip({
      x: mark.px,
      y: mark.y - dotR,
      under: mark.y + dotR + 4,
      title: `${seasonShort} · ${event.category}`.trim(),
      detail: event.totalRaceLaps ? `lap ${event.startLap} of ${event.totalRaceLaps}` : `lap ${event.startLap}`,
      action: debriefIds.has(event.sessionId) ? 'open the race page' : null
    });
  };

  const openMark = (mark: CautionMark) => {
    if (debriefIds.has(mark.event.sessionId)) navigate(`/races/${encodeURIComponent(mark.event.sessionId)}`);
  };

  const rowStyle = { fontSize: 12, color: 'var(--ink-secondary)', fontVariantNumeric: 'tabular-nums' as const };

  return (
    <div ref={ref} style={{ width: '100%', position: 'relative', marginTop: 4 }}>
      {width > 0 && marks.length > 0 ? (
        <svg width={width} height={height} role="img" aria-label="Where full-course cautions fall across the race here">
          {/* Third dividers + labels: opening | middle | final. */}
          {[1 / 3, 2 / 3].map((fraction) => (
            <line key={fraction} x1={x(fraction)} x2={x(fraction)} y1={Math.max(topPad, 12)} y2={axisY + 6} stroke="var(--grid-hairline)" />
          ))}
          <line x1={plotLeft} x2={plotRight} y1={axisY} y2={axisY} stroke="var(--grid-hairline)" />
          {(['opening', 'middle', 'final'] as const).map((band, index) => (
            <text
              key={band}
              x={x((index + 0.5) / 3)}
              y={axisY + 19}
              textAnchor="middle"
              fill="var(--ink-muted)"
              fontFamily={chartFont}
              fontSize={12}
            >
              {band} third
            </text>
          ))}
          {marks.map((mark) => {
            const event = mark.event;
            const linked = debriefIds.has(event.sessionId);
            const isActive = active === mark.index;
            const label = `${event.seasonYear ?? ''} caution: ${event.category.toLowerCase()}, lap ${event.startLap}${
              event.totalRaceLaps ? ` of ${event.totalRaceLaps}` : ''
            }${linked ? ', opens the race page' : ''}`.trim();
            return (
              <g
                key={`${event.sessionId}-${event.startLap}-${mark.index}`}
                tabIndex={0}
                role={linked ? 'link' : 'img'}
                aria-label={label}
                style={{ cursor: linked ? 'pointer' : 'default', outline: 'none' }}
                {...tap.target(mark.index, { show: () => focusMark(mark), hide: clear, open: linked ? () => openMark(mark) : null })}
                onFocus={() => focusMark(mark)}
                onBlur={clear}
                onKeyDown={(keyEvent) => {
                  if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
                    keyEvent.preventDefault();
                    openMark(mark);
                  }
                }}
              >
                <circle cx={mark.px} cy={mark.y} r={hitR} fill="transparent" />
                {isActive ? (
                  <circle
                    cx={mark.px}
                    cy={mark.y}
                    r={dotR + 4}
                    fill="none"
                    stroke="var(--ink-primary)"
                    strokeWidth={1.5}
                    style={{ pointerEvents: 'none' }}
                  />
                ) : null}
                <circle
                  cx={mark.px}
                  cy={mark.y}
                  r={isActive ? dotR + 1 : dotR}
                  fill="var(--ink-primary)"
                  style={{ opacity: active !== null && !isActive ? 0.22 : 1, transition: 'opacity 150ms ease', pointerEvents: 'none' }}
                />
              </g>
            );
          })}
        </svg>
      ) : null}
      {tip ? <ChartTipCard tip={tip} width={width} tap={tap} /> : null}
      {/* Non-hover event list: year · lap · cause for every caution, reachable
          by keyboard and screen reader with no chart interaction. */}
      <ul aria-label="Every full-course caution here, by year and lap" style={{ listStyle: 'none', margin: '10px 0 0', padding: 0, display: 'grid', gap: 3 }}>
        {listed.map((event, index) => {
          const linked = debriefIds.has(event.sessionId);
          const text = `${event.seasonYear ?? '—'} · lap ${event.startLap}${event.totalRaceLaps ? ` of ${event.totalRaceLaps}` : ''} · ${event.category.toLowerCase()}`;
          return (
            <li key={`${event.sessionId}-${event.startLap}-${index}`}>
              {linked ? (
                <Link to={`/races/${encodeURIComponent(event.sessionId)}`} className="navlink" style={{ ...rowStyle, padding: 0, textDecoration: 'none' }}>
                  {text}
                </Link>
              ) : (
                <span style={rowStyle}>{text}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
};

const CautionPrior = ({ trackName }: { trackName: string }) => {
  const atlas = uiDataPackage.screens.careerLab.cautionAtlas;
  const debriefIds = useDebriefIds();
  const target = trackName.trim().toLowerCase();
  const venue = (atlas.byVenue ?? []).find((row) => row.trackName.trim().toLowerCase() === target) ?? null;
  if (!venue || (venue.races ?? 0) === 0) return null; // no history here — nothing to count

  const sourcePill = (
    <SourcePill
      title={`Cautions at ${venueName(trackName)}`}
      entries={[
        {
          label: 'Official caution summaries',
          path: 'data/career/career.dataset.json',
          note: `Full-course cautions at ${venueName(trackName)} from the official INDY NXT Results-PDF caution summaries: start and end lap, and cause.`
        },
        {
          label: 'Caution atlas · per venue',
          path: 'analysis/caution-atlas/output/tables/caution_by_venue.csv',
          note: 'Counts per race, thirds of the race, and cause groupings. Validated, descriptive counting only.'
        }
      ]}
      caveats={atlas.caveats}
    />
  );

  const cautions = venue.cautions ?? 0;
  const races = venue.races ?? 0;

  // Honest, warm empty state: a clean record here is good news, said plainly.
  if (cautions === 0) {
    return (
      <Card title="Cautions here" action={sourcePill}>
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
          His {restartCountWord(races)} {venueName(trackName)} race{races === 1 ? '' : 's'} ran clean, with no full-course cautions on the books here.
        </p>
      </Card>
    );
  }

  const venueEvents = (atlas.events ?? []).filter((event) => event.trackName.trim().toLowerCase() === target);
  const thirdLine = cautionThirdPhrase(venue);
  const causeLine = cautionCausePhrase(venue);
  const durationLaps = venue.medianDurationLaps;

  return (
    <Card title="Cautions here" action={sourcePill}>
      <p style={{ margin: '0 0 4px', fontSize: 15, color: 'var(--ink-primary)', fontWeight: 560 }}>
        {`Cautions at ${venueShort(trackName)}: ${cautionRatePhrase(venue)}`}
      </p>
      <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--ink-secondary)' }}>
        {`Across his ${restartCountWord(races)} visit${races === 1 ? '' : 's'} · ${cautions} caution${cautions === 1 ? '' : 's'} on the books`}
        {thirdLine ? ` · ${thirdLine.replace(/\.$/, '')}.` : '.'}
      </p>

      <CautionStrip events={venueEvents} debriefIds={debriefIds} />

      {causeLine ? (
        <p style={{ margin: '10px 0 0', fontSize: 13, color: 'var(--ink-secondary)' }}>{causeLine}</p>
      ) : null}
      <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Each mark a full-course caution, placed by the lap it flew · official Results-PDF caution summary
        {durationLaps !== null ? ` · they’ve run about ${fmtCount(durationLaps)} lap${durationLaps === 1 ? '' : 's'} before the green` : ''}.
      </p>
    </Card>
  );
};

/* ---------- the Friday signal: best practice rank → race finish ---------- */

const FridaySlope = ({ prep, debriefIds }: { prep: UiNextEventPrep; debriefIds: Set<string> }) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const { navigate } = useRouter();
  const [hovered, setHovered] = useState<string | null>(null);
  const [tip, setTip] = useState<ChartTip | null>(null);
  const tap = useTapPreview();
  const rows = prep.fridaySignal.filter((row) => row.officialStatus === 'running' && row.bestPracticeRank !== null && row.raceFinish !== null);
  if (rows.length < 3) return null;
  const worst = Math.max(...rows.flatMap((row) => [row.bestPracticeRank ?? 1, row.raceFinish ?? 1]));
  const maxRank = Math.max(worst + 1, 12);
  const height = 210;
  const top = 26;
  const bottom = height - 22;
  const leftX = width < 480 ? 96 : 130;
  const rightX = width - (width < 480 ? 96 : 130);
  const y = (rank: number) => top + ((rank - 1) / (maxRank - 1)) * (bottom - top);

  /* Same-track finish labels can land a position apart; spread any pair
   * closer than a line-height so neither is obscured. */
  const labeledRows = rows.filter((row) => row.sameTrack);
  const labelY = new Map<string, number>(labeledRows.map((row) => [row.sessionId, y(row.raceFinish as number)]));
  const ordered = [...labeledRows].sort((a, b) => (labelY.get(a.sessionId) ?? 0) - (labelY.get(b.sessionId) ?? 0));
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = labelY.get(ordered[index - 1].sessionId) ?? 0;
    const current = labelY.get(ordered[index].sessionId) ?? 0;
    if (current - previous < 14) labelY.set(ordered[index].sessionId, previous + 14);
  }

  const leave = () => {
    setHovered(null);
    setTip(null);
  };

  return (
    <div ref={ref} style={{ width: '100%', position: 'relative' }}>
      {width > 0 ? (
        <svg width={width} height={height} role="img" aria-label="Best practice rank versus race finish on ovals">
          {[leftX, rightX].map((columnX) => (
            <line key={columnX} x1={columnX} x2={columnX} y1={top - 6} y2={bottom + 6} stroke="var(--grid-hairline)" />
          ))}
          <text x={leftX} y={14} textAnchor="middle" fill="var(--ink-secondary)" fontFamily={chartFont} fontSize={12} fontWeight={550}>
            Friday practice
          </text>
          <text x={rightX} y={14} textAnchor="middle" fill="var(--ink-secondary)" fontFamily={chartFont} fontSize={12} fontWeight={550}>
            Race finish
          </text>
          {[1, Math.round(maxRank / 2), maxRank].map((rank) => (
            <text
              key={rank}
              x={leftX - 34}
              y={y(rank)}
              textAnchor="end"
              dominantBaseline="middle"
              fill="var(--ink-muted)"
              fontFamily={chartFont}
              fontSize={12}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              P{rank}
            </text>
          ))}
          {rows.map((row) => {
            const practice = row.bestPracticeRank as number;
            const finish = row.raceFinish as number;
            const linked = debriefIds.has(row.sessionId);
            const isHovered = hovered === row.sessionId;
            const focused = isHovered || (hovered === null && row.sameTrack);
            const seasonShort = row.seasonYear !== null ? `’${String(row.seasonYear).slice(2)}` : '';
            const rowLabel = `${seasonShort} ${venueShort(row.trackName)}`;
            return (
              <g
                key={row.sessionId}
                style={{ cursor: linked ? 'pointer' : 'default' }}
                {...tap.target(row.sessionId, {
                  show: () => {
                    setHovered(row.sessionId);
                    setTip({
                      x: (leftX + rightX) / 2,
                      y: Math.min(y(practice), y(finish)),
                      over: Math.min(y(practice), y(finish)) - 6,
                      under: Math.max(y(practice), y(finish)) + 6,
                      title: rowLabel,
                      detail: `best practice P${practice} → finished P${finish}`,
                      action: linked ? 'open the race page' : null
                    });
                  },
                  hide: leave,
                  open: linked ? () => navigate(`/races/${encodeURIComponent(row.sessionId)}`) : null
                })}
              >
                <line x1={leftX} x2={rightX} y1={y(practice)} y2={y(finish)} stroke="transparent" strokeWidth={14} />
                <g style={{ opacity: hovered !== null && !isHovered ? 0.12 : focused ? 1 : 0.34, transition: 'opacity 150ms ease' }}>
                  <line
                    x1={leftX}
                    x2={rightX}
                    y1={y(practice)}
                    y2={y(finish)}
                    stroke="var(--ink-primary)"
                    strokeWidth={focused ? 2.2 : 1.6}
                    strokeLinecap="round"
                    style={{ pointerEvents: 'none' }}
                  />
                  <circle cx={leftX} cy={y(practice)} r={3.4} fill="var(--surface-1)" stroke="var(--ink-primary)" strokeWidth={1.6} />
                  <circle cx={rightX} cy={y(finish)} r={row.sameTrack ? 4.6 : 3.4} fill={row.sameTrack ? 'var(--bryce)' : 'var(--ink-primary)'} />
                  {row.sameTrack ? (
                    <text
                      x={rightX + 12}
                      y={labelY.get(row.sessionId) ?? y(finish)}
                      dominantBaseline="middle"
                      fill="var(--ink-primary)"
                      fontFamily={chartFont}
                      fontSize={12}
                      fontWeight={620}
                      style={{ fontVariantNumeric: 'tabular-nums' }}
                    >
                      {seasonShort} · P{finish}
                    </text>
                  ) : null}
                </g>
              </g>
            );
          })}
        </svg>
      ) : null}
      {tip ? <ChartTipCard tip={tip} width={width} tap={tap} /> : null}
    </div>
  );
};

/* Family copy over signed numbers (#25). Builder convention (build-ui-data-
 * package.mjs): medianPositionsBetter = bestPracticeRank - raceFinish, so
 * POSITIVE means race day finished better than Friday. The copy claims
 * "better" only when the sign says so; a negative median is stated as the
 * field sharpening on race day — a fact about the day, not a verdict. */
const smallCountWords = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const placesPhrase = (medianPositionsBetter: number | null): string | null => {
  if (medianPositionsBetter === null || medianPositionsBetter <= 0) return null;
  const places = Math.round(medianPositionsBetter);
  const word = places <= 10 ? smallCountWords[places] : String(places);
  return `${word} ${places === 1 ? 'place' : 'places'}`;
};

const FridaySignal = ({ prep, trackTypeName, debriefIds }: { prep: UiNextEventPrep; trackTypeName: string; debriefIds: Set<string> }) => {
  const summary = prep.fridaySummary;
  if (summary.weekendCount < 3) return null;
  const betterBy = placesPhrase(summary.medianPositionsBetter);
  return (
    <Card
      title="The Friday signal"
      action={
        <SourcePill
          title="Practice rank vs race finish"
          entries={[
            {
              label: 'Prep session signals',
              path: 'analysis/indy-nxt-discovery/output/deep_dive/tables/prep_session_signals.csv',
              note: `Best practice rank and race result for every Bryce ${trackTypeName.toLowerCase()} weekend with practice data. Mechanical-DNF weekend excluded from the summary count, shown in the drawer.`
            }
          ]}
          caveats={prep.caveats}
        />
      }
    >
      <p style={{ margin: '0 0 6px', fontSize: 13.5, color: 'var(--ink-secondary)', maxWidth: '58ch' }}>
        On {trackTypeName.toLowerCase()}s, his race finish beat his best practice rank in{' '}
        <strong style={{ color: 'var(--ink-primary)' }}>
          {summary.finishBeatBestPractice} of {summary.weekendCount}
        </strong>{' '}
        clean weekends{betterBy ? `, typically finishing ${betterBy} better` : ''}.
        {betterBy || summary.finishBeatBestPractice * 2 > summary.weekendCount
          ? ' If you liked practice, you’ll love the race.'
          : ' Race day runs deeper than Friday. The whole field sharpens when it counts.'}
      </p>
      <FridaySlope prep={prep} debriefIds={debriefIds} />
      <p className="caption caption--secondary" style={{ margin: '6px 0 0' }}>
        Gold dots: {venueShort(prep.trackName)} weekends. Practice order and race format differ; read as a signal, not a scale.
      </p>
    </Card>
  );
};

/* ---------- the points picture: the neighborhood around Bryce ---------- */

const PointsStrip = ({ snapshot }: { snapshot: Extract<UiStandingsSnapshot, { available: true }> }) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const [tip, setTip] = useState<ChartTip | null>(null);
  const tap = useTapPreview();
  const bryceRank = snapshot.bryce.pointsRankInCapture;
  const nearby = snapshot.entries.filter((entry) => Math.abs(entry.pointsRankInCapture - bryceRank) <= 3);
  const minPoints = Math.min(...nearby.map((entry) => entry.points));
  const maxPoints = Math.max(...nearby.map((entry) => entry.points));
  const pad = Math.max(Math.round((maxPoints - minPoints) * 0.08), 6);
  const domainMin = minPoints - pad;
  const domainMax = maxPoints + pad;
  const height = 74;
  const axisY = 40;
  const x = (points: number) => 14 + ((points - domainMin) / (domainMax - domainMin)) * (width - 28);
  /* On narrow cards the interior rival labels collide; the list below carries
   * the values, so the strip keeps only its endpoints (anchoring the scale)
   * and Bryce. */
  const labelAllRivals = width >= 560;
  const endpointRanks = new Set([nearby[0]?.pointsRankInCapture, nearby[nearby.length - 1]?.pointsRankInCapture]);

  return (
    <div ref={ref} style={{ width: '100%', position: 'relative' }}>
      {width > 0 ? (
        <svg width={width} height={height} role="img" aria-label="Championship points around Bryce">
          <line x1={14} x2={width - 14} y1={axisY} y2={axisY} stroke="var(--grid-hairline)" strokeWidth={1.5} />
          {nearby.map((entry) => {
            const pointX = x(entry.points);
            const above = entry.pointsRankInCapture % 2 === 0;
            const gap = entry.points - snapshot.bryce.points;
            const gapText = entry.isBryce ? null : gap > 0 ? `+${gap} on Bryce` : `−${Math.abs(gap)} behind Bryce`;
            const hoverTarget = (
              <circle
                cx={pointX}
                cy={axisY}
                r={12}
                fill="transparent"
                {...tap.target(entry.carNo, {
                  show: () =>
                    setTip({
                      x: pointX,
                      y: axisY - 8,
                      over: axisY - 12,
                      under: axisY + 12,
                      title: entry.driverName,
                      detail: `${entry.points} pts${gapText ? ` · ${gapText}` : ''}`
                    }),
                  hide: () => setTip(null)
                })}
              />
            );
            return (
              <g key={entry.carNo}>
                {entry.isBryce ? (
                  <>
                    <rect x={pointX - 9} y={axisY - 9} width={18} height={18} rx={5} fill="var(--bryce)" />
                    <text
                      x={pointX}
                      y={axisY + 0.5}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill="var(--bryce-ink-on)"
                      fontFamily={chartFont}
                      fontSize={12}
                      fontWeight={700}
                    >
                      9
                    </text>
                    <text
                      x={pointX}
                      y={axisY + 26}
                      textAnchor="middle"
                      fill="var(--ink-primary)"
                      fontFamily={chartFont}
                      fontSize={12}
                      fontWeight={640}
                      style={{ fontVariantNumeric: 'tabular-nums' }}
                    >
                      {entry.points}
                    </text>
                  </>
                ) : (
                  <>
                    <circle cx={pointX} cy={axisY} r={4} fill="var(--ink-primary)" fillOpacity={0.55} />
                    {labelAllRivals || endpointRanks.has(entry.pointsRankInCapture) ? (
                      <text
                        x={pointX}
                        y={above ? axisY - 14 : axisY + 20}
                        textAnchor={labelAllRivals ? 'middle' : entry.points < snapshot.bryce.points ? 'start' : 'end'}
                        fill="var(--ink-secondary)"
                        fontFamily={chartFont}
                        fontSize={12}
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {entry.driverName.split(' ').slice(-1)[0]} {entry.points}
                      </text>
                    ) : null}
                  </>
                )}
                {hoverTarget}
              </g>
            );
          })}
        </svg>
      ) : null}
      {tip ? <ChartTipCard tip={tip} width={width} tap={tap} /> : null}
    </div>
  );
};

const PointsPicture = ({ snapshot }: { snapshot: UiStandingsSnapshot }) => {
  const [hoveredCar, setHoveredCar] = useState<string | null>(null);
  if (!snapshot.available) {
    return (
      <Card title="The points picture">
        <Unavailable>Standings context is unavailable in this build: {snapshot.reason}</Unavailable>
      </Card>
    );
  }
  const bryceRank = snapshot.bryce.pointsRankInCapture;
  const rivals = snapshot.entries.filter((entry) => !entry.isBryce && Math.abs(entry.pointsRankInCapture - bryceRank) <= 3);
  const nextUp = snapshot.entries.find((entry) => entry.pointsRankInCapture === bryceRank - 1);
  const officialStandings = snapshot.sourceState === 'official_championship_standings';
  const pointsSourceEntry = officialStandings
    ? {
        label: 'Official INDY NXT championship standings',
        path: snapshot.capturePath,
        note: `Full-field official points and championship rank from ${snapshot.sessionName ?? 'the official year summary'}${
          snapshot.eventName ? ` after ${snapshot.eventName}` : ''
        }.`
      }
    : {
        label: 'Race Control capture · last completed race',
        path: snapshot.capturePath,
        note: `Full-field running points at the end of ${snapshot.eventName ?? 'the last race'} (${snapshot.sessionName ?? 'race'}). The /api/timing route serves the same capture.`
      };

  return (
    <Card
      title="The points picture"
      action={
        <SourcePill
          title="Championship points around Bryce"
          entries={[
            pointsSourceEntry,
            {
              label: 'Career head-to-head',
              path: 'analysis/indy-nxt-discovery/output/tables/indy_nxt_head_to_head.csv',
              note: 'Shared-race records vs each rival across all Bryce INDY NXT seasons.'
            }
          ]}
          caveats={snapshot.caveats}
        />
      }
    >
      <p style={{ margin: '0 0 2px', fontSize: 13.5, color: 'var(--ink-secondary)', maxWidth: '60ch' }}>
        <strong style={{ color: 'var(--ink-primary)' }}>{snapshot.bryce.points} points</strong> with {snapshot.racesRemaining}{' '}
        races left{nextUp ? `. ${nextUp.driverName.split(' ').slice(-1)[0]} is ${nextUp.points - snapshot.bryce.points} up the road` : ''}.
      </p>
      <PointsStrip snapshot={snapshot} />
      <div className="stack" style={{ gap: 0, marginTop: 6 }}>
        {rivals.map((entry) => {
          /* Points proximity is this module's one question: spatial words, never
           * a bare signed number (editorial law). Bryce is the reference the whole
           * card is anchored to. */
          const gap = entry.points - snapshot.bryce.points;
          const gapText =
            gap === 0
              ? 'level on points'
              : `${Math.abs(gap)} ${Math.abs(gap) === 1 ? 'point' : 'points'} ${gap > 0 ? 'ahead' : 'behind'}`;
          /* Career head-to-head is context, not the headline — it reads Bryce-first
           * with its own labeled denominator, one quiet line down. */
          const h2h = entry.headToHead;
          const sharedRaces =
            h2h?.racesTogether ??
            (h2h && h2h.bryceAhead !== null && h2h.bryceBehind !== null ? h2h.bryceAhead + h2h.bryceBehind : null);
          const record =
            h2h && h2h.bryceAhead !== null && sharedRaces !== null && sharedRaces > 0
              ? `Bryce ahead in ${h2h.bryceAhead} of their ${sharedRaces} shared races`
              : null;
          return (
            <div
              key={entry.carNo}
              onMouseEnter={() => setHoveredCar(entry.carNo)}
              onMouseLeave={() => setHoveredCar(null)}
              style={{
                padding: '7px 10px',
                margin: '0 -10px',
                borderRadius: 8,
                borderBottom: '1px solid var(--grid-hairline)',
                fontSize: 13,
                background: hoveredCar === entry.carNo ? 'var(--fill-hover)' : 'transparent',
                transition: 'background 150ms ease'
              }}
            >
              <div className="row row--between" style={{ gap: 10 }}>
                <span style={{ fontWeight: 520 }}>{entry.driverName}</span>
                <span className="tnum" style={{ color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>
                  {gapText}
                </span>
              </div>
              {record ? (
                <div className="caption caption--secondary" style={{ marginTop: 2 }}>
                  {record}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      <p className="caption caption--secondary" style={{ margin: '10px 0 0' }}>
        {officialStandings
          ? 'Points and rank from the official INDY NXT championship standings'
          : `Points from our timing capture at ${shortVenue(snapshot.eventName)} · unofficial`}{' '}
        · head-to-head counts every shared race since 2024.
      </p>
    </Card>
  );
};

/* ---------- races that rhyme ---------- */

const AnalogRaces = ({ event, debriefIds }: { event: UpcomingPrepEvent; debriefIds: Set<string> }) => {
  const analogs = Array.isArray(event.analogRaces) ? (event.analogRaces as unknown as Row[]) : [];
  if (analogs.length === 0) return null;
  return (
    <Card title="Races that rhyme with this one">
      {/* Divided rows on the card's own surface — no card-in-a-card (DESIGN_TASTE
          blacklist #16). The match kind is quiet trailing text, not a pill. */}
      <div className="stack" style={{ gap: 0 }}>
        {analogs.slice(0, 5).map((analog, index) => {
          const sessionId = asString(analog.sessionId);
          const label = asString(analog.raceLabel) ?? `Analog ${index + 1}`;
          const kind = asString(analog.analogType) === 'same_track' ? 'same track' : 'same track type';
          const linked = sessionId !== null && debriefIds.has(sessionId);
          const last = index === Math.min(analogs.length, 5) - 1;
          const row = (
            <div
              className="row row--between"
              style={{ padding: '10px 0', gap: 10, borderBottom: last ? 'none' : '1px solid var(--divider)' }}
            >
              <span className="link-row__label" style={{ fontSize: 13.5, fontWeight: linked ? 600 : 450 }}>{label}</span>
              <span className="row" style={{ gap: 12, whiteSpace: 'nowrap' }}>
                <span className="caption caption--secondary">{kind}</span>
                {linked ? <span style={{ color: 'var(--ink-secondary)', fontSize: 12 }}>debrief →</span> : null}
              </span>
            </div>
          );
          return linked && sessionId ? (
            <Link key={label + index} to={`/races/${encodeURIComponent(sessionId)}`} className="link-row">
              {row}
            </Link>
          ) : (
            <div key={label + index}>{row}</div>
          );
        })}
      </div>
    </Card>
  );
};

/* ---------- session weather: what the recorder reads while a session runs ---------- */

const RaceWeekSessionWeather = () => {
  const { data } = useSessionWeatherNow();
  return <SessionWeatherCard data={data} />;
};

/* ---------- weather window: current-now + the race-hour strip ----------
 *  The near-track weather hook, its report reader, and the wind-pill builder
 *  now live in app/useEventWeather.ts so the Home race-day hero reads from the
 *  exact same source — the "now" pill can never disagree with this window. */

const WeatherWindow = ({
  weather,
  unavailable,
  raceDate,
  raceSessionId,
  lastVisit
}: {
  weather: EventWeather | null;
  unavailable: boolean;
  raceDate: string;
  raceSessionId: string | null;
  lastVisit: UiVenueDossierVisit | null;
}) => {
  // First load in flight: stay quiet. Only render the module once we have a
  // reading or the retries have exhausted into an honest unavailable state.
  if (!weather && !unavailable) return null;
  const current = weather?.current ?? null;
  const raceHour = weather?.raceHour ?? [];
  const observedLabel = observedAgoLabel(weather?.observedAt ?? null);
  // The race-hour line carries the year-over-year context the dropped dossier
  // forecast column used to hold: the race slot's forecast temperature against
  // the most recent visit's race-hour reading, as a neutral fact delta.
  const raceSlot = raceSessionId ? raceHour.find((slot) => slot.sessionId === raceSessionId) ?? null : null;
  const priorConditions = lastVisit?.conditions ?? null;
  const priorYear = lastVisit?.seasonYear ?? null;
  const raceYear = Number(raceDate.slice(0, 4));
  const priorRaceLabel =
    priorYear !== null ? (priorYear === raceYear - 1 ? "last year's race" : `${priorYear}'s race`) : 'the last race here';
  const header = (
    <>
      <CloudSun size={15} aria-hidden />
      Weather window
    </>
  );
  const sourcePill = (
    <SourcePill
      title="Weather window"
      entries={[
        {
          label: 'National Weather Service forecast + nearest station observation',
          path: '/api/weather/upcoming',
          note: 'Ambient near-track weather. Not official INDY NXT weather and not track temperature.'
        }
      ]}
      caveats={['NWS is the nearest station and grid forecast, not a sensor at the track surface.']}
    />
  );
  if (!weather) {
    return (
      <Card className="card--flex" title={header} action={sourcePill}>
        <Unavailable>Weather is unavailable right now because the near-track feed didn&apos;t answer. It refreshes on the next check.</Unavailable>
      </Card>
    );
  }
  return (
    <Card className="card--flex" title={header} action={sourcePill}>
      {current && current.tempF !== null ? (
        <>
          {/* The timeframe label carries the reading: what it is and how old.
              No reader should have to wonder which card is "now". */}
          <div className="caption" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 6 }}>
            <span>At the track right now</span>
            {observedLabel ? <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>· {observedLabel}</span> : null}
          </div>
          {/* One baseline for all four: label + value only. Wind carries its
              direction inside the value ("7 mph NNE", "calm" at 0), so it sits
              level with Air/Humidity/Sky — no orphaned sub-line (Jack's review). */}
          <div className="weather-stats">
            <Stat label="Air" value={<span className="tnum">{current.tempF}°F</span>} />
            {current.humidityPct !== null ? (
              <Stat label="Humidity" value={<span className="tnum">{Math.round(current.humidityPct)}%</span>} />
            ) : null}
            {current.windMph !== null ? (
              <Stat label="Wind" value={<span className="tnum">{formatWind(current.windMph, current.windCardinal)}</span>} />
            ) : null}
            {current.sky ? <Stat label="Sky" value={<span style={{ fontSize: 17 }}>{current.sky.toLowerCase()}</span>} /> : null}
          </div>
        </>
      ) : (
        <Unavailable>Current near-track conditions appear here once the weather service reaches the venue.</Unavailable>
      )}

      <div style={{ borderTop: '1px solid var(--divider)', margin: '16px 0 0', paddingTop: 14 }}>
        {/* The label carries the hour and the source, so this card reads clearly
            as the forecast — the future — against the "right now" card above. */}
        <div className="caption" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 6 }}>
          <span>His race hour</span>
          {raceSlot ? <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>· {raceSlot.when}</span> : null}
          {raceHour.length > 0 ? <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>· NWS forecast</span> : null}
        </div>
        {raceHour.length > 0 ? (
          <div className="stack" style={{ gap: 4, marginTop: 8 }}>
            {raceHour.map((slot, index) => {
              const isRace = raceSessionId !== null && slot.sessionId === raceSessionId;
              // The race slot absorbs the dropped forecast column's YoY read:
              // this year's forecast temp vs the most recent visit's race hour.
              const tempDelta =
                isRace && slot.tempF !== null && priorConditions?.ambientTempF != null
                  ? slot.tempF - priorConditions.ambientTempF
                  : null;
              return (
                <div
                  key={slot.sessionId}
                  className="row row--between"
                  /* Divide between rows only; the last sits flush so no hairline
                     dangles into the dead space before the footnote (Jack's review).
                     alignItems flex-start so the wrapping sky sentence and the
                     stacked reading top-align rather than drift apart on phone. */
                  style={{ padding: '6px 0', alignItems: 'flex-start', borderBottom: index < raceHour.length - 1 ? '1px solid var(--grid-hairline)' : undefined }}
                >
                  {/* The sky sentence takes the flexible width and wraps; the
                      reading column stays on tidy single lines beside it. */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 560 }}>{slot.sessionLabel}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                      {slot.when}
                      {slot.sky ? ` · ${slot.sky.toLowerCase()}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2, flex: 'none', paddingLeft: 12 }}>
                    <div className="row" style={{ gap: 12, alignItems: 'baseline' }}>
                      <span className="tnum" style={{ fontSize: 16, fontWeight: 560, whiteSpace: 'nowrap' }}>{slot.tempText}</span>
                      {slot.windText ? (
                        <span style={{ fontSize: 12, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>{slot.windText}</span>
                      ) : null}
                    </div>
                    {tempDelta !== null && tempDelta !== 0 ? (
                      // Weather is a fact, not a verdict — FactDelta's neutral ink,
                      // never the green/red result colors.
                      <span className="row" style={{ gap: 4, alignItems: 'baseline', fontSize: 12, color: 'var(--ink-muted)', whiteSpace: 'nowrap' }}>
                        <FactDelta delta={tempDelta} unit="°" />
                        vs {priorRaceLabel}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--ink-secondary)' }}>
            The hourly forecast reaches his sessions closer to {formatDate(raceDate, { month: 'long', day: 'numeric' })}. It fills in within a
            day or two of green.
          </p>
        )}
      </div>

      <p className="card__footnote" style={{ marginTop: 'auto', paddingTop: 12, fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Near-track weather · NWS · not official series weather.
      </p>
    </Card>
  );
};

/* ---------- this place, other years (the venue dossier) ---------- */

/** One condition row: label left; value + optional delta right. Weather
 *  deltas ride the row itself (Jack's review) in neutral ink — the FactDelta
 *  grammar, never the verdict colors. */
const ConditionLine = ({ label, value, delta }: { label: string; value: ReactNode; delta?: ReactNode }) => (
  <div className="row row--between" style={{ fontSize: 12.5, padding: '3px 0' }}>
    <span style={{ color: 'var(--ink-muted)' }}>{label}</span>
    <span className="row" style={{ gap: 6, alignItems: 'center', minWidth: 0 }}>
      <span style={{ color: 'var(--ink-secondary)', fontVariantNumeric: 'tabular-nums' }}>{value}</span>
      {delta ?? null}
    </span>
  </div>
);

const VisitColumn = ({
  visit,
  debriefIds
}: {
  visit: UiVenueDossierVisit;
  debriefIds: Set<string>;
}) => {
  const c = visit.conditions;
  const d = visit.deltaVsPrior;
  const finishDelta = d ? formatGain(d.finishDelta) : null;
  const clickable = debriefIds.has(visit.sessionId);
  const inner = (
    <>
      <div className="row row--between" style={{ alignItems: 'baseline' }}>
        <span className="caption" style={{ fontSize: 12.5 }}>{visit.raceLabel}</span>
        {visit.result.fieldSize !== null ? (
          <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{visit.result.fieldSize}-car field</span>
        ) : null}
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'baseline', marginTop: 4 }}>
        <span className="tnum" style={{ fontSize: 21, fontWeight: 620 }}>
          P{visit.result.startPosition ?? '—'} → P{visit.result.finishPosition ?? '—'}
        </span>
        {finishDelta && d ? (
          <span className={`stat__delta ${finishDelta.direction === 'up' ? 'stat__delta--up' : finishDelta.direction === 'down' ? 'stat__delta--down' : 'stat__delta--flat'}`}>
            {finishDelta.text}
          </span>
        ) : null}
      </div>
      <div style={{ marginTop: 8, borderTop: '1px solid var(--grid-hairline)', paddingTop: 6 }}>
        {c ? (
          <>
            <ConditionLine
              label="Air"
              value={c.ambientTempF !== null ? `${c.ambientTempF}°F` : '—'}
              delta={<FactDelta delta={d?.tempDeltaF} unit="°" />}
            />
            <ConditionLine
              label="Humidity"
              value={c.humidityPct !== null ? `${Math.round(c.humidityPct)}%` : '—'}
              delta={<FactDelta delta={d?.humidityDeltaPct} />}
            />
            {/* From→to reads across the columns already (2024 "9 mph SE" →
                2025 "6 mph NNE"); the row is value + speed delta only, no swing
                mini-arrows (Jack's review). */}
            <ConditionLine
              label="Wind"
              value={formatWind(c.windSpeedMph, c.windCardinal)}
              delta={d ? <FactDelta delta={d.windSpeedDeltaMph} unit=" mph" /> : undefined}
            />
            <ConditionLine label="Sky" value={c.sky ?? '—'} />
          </>
        ) : (
          <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>No near-track weather on file for this visit.</div>
        )}
      </div>
    </>
  );
  return clickable ? (
    <Link to={visit.raceHref} className="dossier-col dossier-col--link">
      {inner}
    </Link>
  ) : (
    <div className="dossier-col">{inner}</div>
  );
};

const VenueDossierModule = ({
  venue,
  debriefIds
}: {
  venue: UiVenueDossierVenue;
  debriefIds: Set<string>;
}) => {
  if (venue.visits.length === 0) return null;
  return (
    <Card
      title="This place, other years"
      action={
        <SourcePill
          title="This place, other years"
          entries={[
            { label: 'Official INDY NXT results by venue and year', path: 'data/career/career.dataset.json', note: 'Grid, finish, gain, field size, and official status for every past visit.' },
            { label: 'Race weather (minute by minute)', path: 'public/data/weather-minute/index.json', note: 'Each past visit over its race window: air and wind measured at the track or the nearest airport (NOAA ASOS via the Iowa Environmental Mesonet) where they were, NOAA HRRR where not; track temperature from the trackside sensors (2024–2025) or modeled (2026). Not official series weather.' }
          ]}
          caveats={getVenueDossier().caveats}
        />
      }
    >
      {/* The dossier owns the past: the result and the weather, year by year.
          This weekend's forecast lives in the Weather window, one home per
          timeframe (Jack's review). */}
      <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--ink-secondary)' }}>
        What the day gave him here before: the result and the weather, year by year.
      </p>
      <div className="dossier-grid">
        {venue.visits.map((visit) => (
          <VisitColumn key={visit.sessionId} visit={visit} debriefIds={debriefIds} />
        ))}
      </div>
      <p style={{ margin: '12px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        ▲▽ compare each year against the visit before it. A weather delta is a fact about the day, not a verdict on the drive.
        Air, humidity, wind and sky are each race’s window minute by minute: measured at the track or the nearest
        airport where they were, modeled (NOAA HRRR) where not; not the series’ own weather. Whether the track was wet is
        on each race’s page, with the source that settled it.
      </p>
    </Card>
  );
};

/* ---------- watch last year's race (the year toggle, at the venue's home) ----------
 *  The venue's analytical home earns the same time machine the race pages carry:
 *  a quiet invitation to watch the most recent past race HERE unfold, plus any
 *  earlier watchable years. Joins STRICTLY by venue identity — this venue's own
 *  dossier visits, each resolved through watchableCaptureForRace — never by event
 *  name. Renders nothing at a venue with no prior watchable capture. */
const RaceWeekReplay = ({ venue, upcomingYear }: { venue: UiVenueDossierVenue; upcomingYear: number | null }) => {
  const available = useReplayCatalog();
  const priors = priorYearReplaysAtVenue(available, venue.visits, upcomingYear ?? new Date().getUTCFullYear() + 1);
  if (priors.length === 0) return null;
  const [primary, ...older] = priors;
  const isOwn = isBryceCastCaptureTier(replayProvenance(primary.capture).tier);
  // "Last year's race" only when the most recent prior IS the year before this
  // weekend and it isn't a doubleheader; otherwise name the year, so the copy is
  // never loose about which race it opens.
  const isLastYear = upcomingYear !== null && primary.seasonYear === upcomingYear - 1 && primary.raceLabel.trim() === String(primary.seasonYear);
  const racePhrase = isLastYear ? 'last year’s race here' : `the ${primary.seasonYear} race here`;
  const primaryTitle = isLastYear ? 'Watch last year’s race unfold' : priorYearTitle(primary.seasonYear, primary.raceLabel);
  const primaryCopy = isOwn
    ? `Replay ${racePhrase} from our Race Control timing capture.`
    : `Replay ${racePhrase} from archived timing observations.`;
  return (
    <section className="race-replay" aria-label="Watch a past race at this venue unfold">
      <ReplayAffordance capture={primary.capture} fromSessionId={primary.sessionId} title={primaryTitle} copy={primaryCopy} />
      {older.length > 0 ? (
        <div className="race-replay__years">
          <span className="race-replay__years-lead">Watch an earlier year here</span>
          {older.map((prior) => (
            <ReplayAffordance
              key={prior.sessionId}
              capture={prior.capture}
              fromSessionId={prior.sessionId}
              title={priorYearTitle(prior.seasonYear, prior.raceLabel)}
              variant="compact"
            />
          ))}
        </div>
      ) : null}
    </section>
  );
};

/* ---------- follow the weekend ---------- */

const FollowTheWeekend = () => {
  const session = useApiJson<Row>('/api/session', 120_000);
  const route = (session.data?.broadcastRoute as Row) ?? null;
  const primary = (route?.primaryVideo as Row) ?? null;
  const audio = Array.isArray(route?.audio) ? (route?.audio as Row[]) : [];
  if (!primary && audio.length === 0) return null;
  return (
    <Card
      title={
        <>
          <Tv size={15} aria-hidden />
          Follow the weekend
        </>
      }
    >
      <div className="row row--wrap" style={{ gap: 8 }}>
        {primary ? (
          <a
            href={asString(primary.url) ?? '#'}
            target="_blank"
            rel="noreferrer"
            className="chip chip--bryce"
            style={{ fontSize: 12.5, padding: '7px 14px' }}
          >
            <ExternalLink size={12} aria-hidden />
            Watch on {asString(primary.name) ?? 'broadcast'}
          </a>
        ) : null}
        {audio.slice(0, 2).map((entry, index) => (
          <a
            key={index}
            href={asString(entry.url) ?? '#'}
            target="_blank"
            rel="noreferrer"
            className="chip chip--outline"
            style={{ fontSize: 12.5, padding: '7px 14px' }}
          >
            <ExternalLink size={12} aria-hidden />
            {asString(entry.name) ?? 'Radio'}
          </a>
        ))}
      </div>
      <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Routes from the official schedule feed, showing where the broadcast actually lives this weekend.
      </p>
    </Card>
  );
};

/* ---------- later this season ---------- */

const LaterThisSeason = ({ events }: { events: UpcomingPrepEvent[] }) => {
  if (events.length === 0) return null;
  return (
    <Card title="Later this season">
      <div className="stack" style={{ gap: 4 }}>
        {events.map((event) => {
          const days = daysUntil(event);
          return (
            <div key={event.eventId} className="row row--between" style={{ padding: '7px 0', gap: 12, alignItems: 'baseline', borderBottom: '1px solid var(--grid-hairline)' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 560 }}>{event.eventName}</div>
                <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                  {venueName(event.trackName)} · {trackTypeLabel(event.trackType)}
                </div>
              </div>
              {/* The race's own date, so the day count beside it agrees. */}
              <span className="tnum" style={{ fontSize: 12.5, color: 'var(--ink-secondary)', whiteSpace: 'nowrap', textAlign: 'right' }}>
                {formatDate(raceDayOf(event), { month: 'short', day: 'numeric' })}
                {days !== null ? <span style={{ color: 'var(--ink-muted)' }}> · {days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`}</span> : null}
              </span>
            </div>
          );
        })}
      </div>
    </Card>
  );
};

/* ---------- weekend grouping (double-headers share one HQ) ---------- */

interface Weekend {
  primary: UpcomingPrepEvent;
  races: UpcomingPrepEvent[];
}

const groupWeekend = (events: UpcomingPrepEvent[]): Weekend | null => {
  if (events.length === 0) return null;
  const [primary] = events;
  const primaryTime = new Date(`${primary.eventStartDate}T12:00:00`).getTime();
  const races = events.filter(
    (event) =>
      event.trackName === primary.trackName &&
      Math.abs(new Date(`${event.eventStartDate}T12:00:00`).getTime() - primaryTime) <= 2 * 24 * 3600 * 1000
  );
  return { primary, races };
};

/* ---------- hero blocks (quiet vertical rhythm, hairline-divided) ---------- */

const HeroBlock = ({ label, children, divider }: { label?: string; children: ReactNode; divider?: boolean }) => (
  <div style={divider ? { borderTop: '1px solid var(--divider)', paddingTop: 16 } : undefined}>
    {label ? <span className="caption">{label}</span> : null}
    {children}
  </div>
);

/* ---------- screen ---------- */

export const RaceWeekScreen = () => {
  const prep = getPrepScreen();
  const upcoming = getUpcomingEvents();
  const weekend = useMemo(() => groupWeekend(upcoming), [upcoming]);
  const nextSession = useNextSession();
  const dossierVenue = weekend ? getVenueByTrackName(weekend.primary.trackName) : null;
  const { weather, unavailable: weatherUnavailable } = useEventWeather(
    weekend?.primary.eventId ?? null,
    dossierVenue?.venueId ?? null,
    dossierVenue?.upcoming?.scheduledSessions ?? []
  );
  const nextEventPrep = getNextEventPrep();
  const standings = getStandingsSnapshot();
  const debriefIds = useDebriefIds();
  /* The venue's section intelligence — its anchored sections + available packs,
   * loaded once here and shared by the hero shading and the section suite. Keyed
   * by the upcoming venue, so it is standing practice for every race week. */
  const venueSections = useVenueSectionData(weekend?.primary.trackName ?? null);

  if (!weekend) {
    // A session can record before the package lists its weekend (the first
    // round of a season): its weather still shows here.
    return (
      <OffSeasonRaceWeek>
        <RaceWeekSessionWeather />
      </OffSeasonRaceWeek>
    );
  }

  const { primary, races } = weekend;
  const eventPrep = nextEventPrep && nextEventPrep.eventId === primary.eventId ? nextEventPrep : null;
  const trackTypeName = trackTypeLabel(primary.trackType);
  const outline = trackOutlineFor(primary.trackName);
  const days = daysUntil(primary);
  const sessionMatches =
    nextSession?.startsAt && normalizedName(nextSession.eventName).includes(normalizedName(primary.eventName).slice(0, 12));
  const preciseStart = sessionMatches ? nextSession?.startsAt ?? null : null;
  const later = upcoming.filter((event) => !races.includes(event));
  const hereBefore = eventPrep?.races.filter((race) => race.sameTrack) ?? [];
  /* Verified against the venue prep section pack (2 of 3 Nashville practice
   * sessions had Turn 3 as the best section family); venue-gated until a
   * later session generalizes it from the supplemental pack. */
  const sectionNote =
    primary.trackName === 'Nashville Superspeedway'
      ? { corner: '3', note: 'his strongest section in 2 of 3 past Nashville practice sessions' }
      : null;

  /* The race session and the most recent visit feed the Weather window's
   * race-hour line: it identifies the race slot and carries a neutral
   * year-over-year delta against last year's race hour — the context the
   * dossier's dropped forecast column used to hold (Jack's review). */
  const raceSessionId = dossierVenue?.upcoming?.scheduledSessions.find((session) => session.sessionType === 'race')?.sessionId ?? null;
  const lastVisit = dossierVenue?.visits[dossierVenue.visits.length - 1] ?? null;

  /* Current near-track wind, drawn on the hero shape (real-geo outlines only;
   * TrackArt omits it where the outline has no geographic orientation). Framed
   * "now" so it never reads as a contradiction of the race-hour forecast on the
   * same page, and built from the same hook as the weather window so the two
   * always agree (Jack's review). */
  const heroWind = currentWindPill(weather?.current ?? null, 'now');

  return (
    <div className="page stack">
      <header className="screen-head row row--between" style={{ alignItems: 'flex-end', gap: 14 }}>
        <div>
          <span className="kicker">Race week</span>
          <h1 className="screen-head__title">{primary.eventName}</h1>
          <p className="screen-head__sub row row--wrap" style={{ gap: 6 }}>
            <span className="row" style={{ gap: 5, whiteSpace: 'nowrap' }}>
              <MapPin size={13} aria-hidden />
              {venueName(primary.trackName)}
            </span>
            · {trackTypeName}
            {asNumber(primary.trackLengthMi) !== null ? <> · {formatNumber(primary.trackLengthMi, 2)} mi</> : null}
            {asNumber(primary.cornerCount) !== null && asNumber(primary.cornerCount)! > 0 ? (
              <> · {formatNumber(primary.cornerCount, 0)} corners</>
            ) : null}
          </p>
        </div>
        <SourcePill
          title={prep.title}
          entries={prep.sourceRefs.map((ref) => ({ label: ref.key, path: ref.path, note: ref.note }))}
          caveats={prep.caveats}
        />
      </header>

      <HeroPanel tint="bryce">
        {/* Same three-zone rhythm as the race-detail hero: what's coming | the
            track, dead-center | what he's done here. Nothing wanders. */}
        <div className="hero-race hero-race--week">
          <div>
            {preciseStart ? (
              <HeroBlock
                label={`First session · ${formatDate(preciseStart, { weekday: 'short', month: 'short', day: 'numeric' })} · ${formatClock(preciseStart)} your time${nextSession?.sessionName ? ` · ${nextSession.sessionName}` : ''}`}
              >
                <div style={{ marginTop: 8 }}>
                  <Countdown to={preciseStart} />
                </div>
              </HeroBlock>
            ) : (
              <HeroBlock
                /* Race day is the RACE session's date (raceDayOf), never the
                   weekend's first practice day; a multi-race weekend keeps its
                   weekend-start framing. Days-to-green counts to the race. */
                label={`${
                  races.length > 1
                    ? `Race weekend · ${formatDate(primary.eventStartDate, { weekday: 'long', month: 'long', day: 'numeric' })}`
                    : `Race day · ${formatDate(raceDayOf(primary), { weekday: 'long', month: 'long', day: 'numeric' })}`
                }`}
              >
                <div className="row" style={{ gap: 10, alignItems: 'baseline', marginTop: 6 }}>
                  <span className="figure" style={{ fontSize: 34, lineHeight: 1.05 }}>
                    {days === 0 ? 'Today' : days ?? '—'}
                  </span>
                  <span style={{ fontSize: 14, color: 'var(--ink-secondary)', fontWeight: 500 }}>
                    {days === 0 ? 'race day' : days === 1 ? 'day to green' : 'days to green'}
                  </span>
                </div>
              </HeroBlock>
            )}
            {/* Weather rides here as a quiet caption beside the countdown (#27),
                never a pill on the track line — the geometry stays clean and the
                full reading lives in the Weather window below. */}
            {heroWind ? (
              <p className="caption caption--secondary" style={{ margin: '10px 0 0' }}>
                At the track {heroWind.frame ?? 'now'} · {heroWind.label}
              </p>
            ) : null}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <div className="hero-race__art" style={{ width: '100%' }}>
              {outline ? (
                /* Round 6: the 3D still of the venue's model, shaded by the
                   most recent visit's pace as the Tracks page shades it; a
                   venue with no model keeps the 2D shape below. */
                <HeatTrack
                  trackName={outline.name}
                  maxHeight={190}
                  fallback={
                    <TrackArt
                      outline={outline}
                      /* The most-recent visit's pace lights the shape quietly (the
                         compact no-labels mode the race hero uses). When present it
                         carries the venue read, so the single Turn-note annotation
                         steps aside; unshaded venues keep the annotation. */
                      annotation={venueSections.heroHeat.length > 0 ? null : sectionNote}
                      sections={venueSections.heroHeat.length > 0 ? { resolved: venueSections.heroHeat, showLabels: false } : null}
                      maxHeight={190}
                    />
                  }
                />
              ) : null}
            </div>
            {outline && venueSections.heroHeat.length > 0 && venueSections.mostRecent?.seasonYear ? (
              <p className="caption caption--secondary" style={{ margin: '8px 0 0', textAlign: 'center' }}>
                shaded by his {venueSections.mostRecent.seasonYear} pace here
              </p>
            ) : null}
          </div>
          <div className="row hero-race__aside">
            {hereBefore.length > 0 ? (
              <HeroBlock label="He’s raced here before">
                <div className="row row--wrap" style={{ gap: 24, marginTop: 8 }}>
                  {hereBefore.map((race) => (
                    <Stat
                      key={race.sessionId}
                      label={String(race.seasonYear ?? '')}
                      value={
                        <span className="tnum" style={{ fontSize: 21 }}>
                          P{race.startPosition} → P{race.finishPosition}
                        </span>
                      }
                    />
                  ))}
                </div>
              </HeroBlock>
            ) : (
              <HeroBlock label={`${trackTypeName} record`}>
                <div className="row" style={{ gap: 24, marginTop: 8 }}>
                  <Stat label={`${trackTypeName} races`} value={formatNumber((primary.trackTypeHistory as Row).raceCount, 0)} />
                  <Stat label="Avg finish" value={formatNumber((primary.trackTypeHistory as Row).avgFinish)} />
                </div>
              </HeroBlock>
            )}
          </div>
        </div>
        <div
          className="row"
          style={{ gap: 7, color: 'var(--ink-muted)', fontSize: 12, borderTop: '1px solid var(--divider)', paddingTop: 14, marginTop: 18 }}
        >
          <Route size={12} aria-hidden />
          The live companion arms automatically for every session this weekend.
        </div>
      </HeroPanel>

      {dossierVenue ? (
        <RaceWeekReplay venue={dossierVenue} upcomingYear={primary.eventStartDate ? Number(primary.eventStartDate.slice(0, 4)) : null} />
      ) : null}

      {dossierVenue && dossierVenue.visits.length > 0 ? (
        <VenueDossierModule venue={dossierVenue} debriefIds={debriefIds} />
      ) : null}

      {/* The venue's full analytical home: the section heat map for the upcoming
          track (defaulting to the most recent visit, a quiet year toggle when
          there is more than one) and its year-over-year shapes — the depth the
          team reads without leaving Race Week. Renders nothing at a venue with
          no anchored sections. */}
      {outline ? <VenueSectionSuite outline={outline} data={venueSections} /> : null}

      {eventPrep ? <OvalStory prep={eventPrep} trackTypeName={trackTypeName} debriefIds={debriefIds} /> : null}

      <RestartPrior trackName={primary.trackName} />

      <CautionPrior trackName={primary.trackName} />

      <div className="grid grid--2">
        {eventPrep ? <FridaySignal prep={eventPrep} trackTypeName={trackTypeName} debriefIds={debriefIds} /> : null}
        <PointsPicture snapshot={standings} />
      </div>

      <RaceWeekSessionWeather />

      <div className="grid grid--2">
        <FollowTheWeekend />
        <WeatherWindow
          weather={weather}
          unavailable={weatherUnavailable}
          raceDate={raceDayOf(primary)}
          raceSessionId={raceSessionId}
          lastVisit={lastVisit}
        />
      </div>

      <div className="grid grid--fit">
        <AnalogRaces event={primary} debriefIds={debriefIds} />
        <LaterThisSeason events={later} />
      </div>
    </div>
  );
};
