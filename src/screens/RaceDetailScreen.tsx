import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Flag, Users } from 'lucide-react';
import { Card, SourcePill, Stat, Unavailable, type SourceEntry } from '../app/components';
import { ChartTipCard, chartFont, inkGoldDiverging, useCoarsePointer, useMeasuredWidth, type ChartTip } from '../app/charts';
import { TrackArt } from '../app/trackArt';
import { useTapPreview } from '../app/tapPreview';
import { trackOutlineFor, type TrackOutline } from '../assets/tracks';
import {
  hasDerivedRemainder,
  measuredSectionCount,
  measuredTrackSectionsFor,
  trackSectionsFor,
  type TrackSectionAnchorSet
} from '../assets/tracks/sections';
import {
  MIN_CLEAN_LAPS,
  resolveHeatSections,
  sectionObservationsFromLaps,
  sectionObservationsFromRaceStory,
  type SectionObservationSet
} from '../data/sectionObservations';
import { TrackModelSlot } from '../three/TrackModelSlot';
import { TrackWeatherProvider, clockOf, sceneWeatherFor, useWeatherMinuteFile } from '../three/weather/sceneWeather';
import { RADAR_SRC, groupedSources, summarySourceWords, type WeatherMinuteFile } from '../data/weatherMinute';
import { wetDryCall } from '../app/wetDry';
import type { TrackModelSection } from '../three/TrackModel3D';
import { loadSectionLaps, sectionLapVisitsFor, type SectionLapsPack } from '../data/sectionLaps';
import { loadPassMarks, resolvePassMarks, type PassMarksPack } from '../data/passMarks';
import { uiDataPackage } from '../data/uiDataPackage';
import { labelledRaceTitle } from './careerRaceNames';
import { causeClause } from '../data/cautionCause';
import {
  SectionHeatCard,
  VenueYearsCard,
  againstFieldWords,
  budgetMissingCopy,
  lapBudgetOf,
  sectionsInLapOrder,
  validPriorComparison
} from './sectionIntelligence';
import { asNumber, asString, formatDate, formatGain, formatNumber, formatPosition, formatWind, ordinal, shortVenue } from '../app/format';
import { restartBaselineSentence, restartThinVenueNote } from '../data/restartBaseline';
import { Link } from '../app/router';
import { displayRaceLabel, loadDebriefBySessionId, roundIndexOf, type ArchiveEntry } from '../data/debriefArchive';
import { loadRaceStory, type RaceStoryPack, type RaceStoryLapDriver } from '../data/raceStory';
import { getVenueBySessionId, pastVisits } from '../data/venueDossier';
import { FactDelta } from '../app/weatherGlyphs';
import type { UiRaceWeather, UiRaceWeatherMinute, UiVenueDossierVenue, UiVenueDossierVisit, UiWeatherMinuteSnapshot } from '../data/uiDataPackage';
import { windCardinal } from '../app/format';
import {
  isBryceCastCaptureTier,
  watchableCaptureForRace,
  replayProvenance,
  priorYearReplaysAtVenue,
  type ReplayProvenance,
  type ReplaySessionInfo
} from '../data/replayAvailable';
import { ReplayAffordance, priorYearTitle, useReplayCatalog } from './replayAffordance';
import { QualifyingRunByRunCard } from './qualifyingRunByRun';
import { resolveQualifyingHeatMode } from './qualifyingHeat';
import { useQualiLabForRace } from '../data/qualiLab';
import { TimingCoverageCard } from './timingCoverageCard';
import { switchValue } from '../review/switches';
import './tracks.css';
import './race.css';
import './lapYellow.css';

type Row = Record<string, unknown>;

/* ---------- the lap chart: every car, every lap; Bryce in ink ---------- */

const rivalInk = 'rgba(29, 29, 31, 0.16)';
const teammateInk = 'rgba(29, 29, 31, 0.38)';

const triggerCopy: Record<string, string> = {
  green_flag_gain: 'passing under green',
  green_flag_loss: 'lost ground under green',
  caution_reorder_gain: 'moved up in the caution shuffle',
  caution_reorder_loss: 'shuffled back under caution',
  restart_gain: 'gained on the restart',
  restart_loss: 'slipped back on the restart'
};

/** Tiny checkered tick beside the final-lap axis label. */
const CheckeredTick = ({ x, y }: { x: number; y: number }) => (
  <g transform={`translate(${x} ${y})`} aria-hidden>
    {[0, 1, 2, 3].map((column) =>
      [0, 1].map((row) => (
        <rect
          key={`${column}-${row}`}
          x={column * 3}
          y={row * 3}
          width={3}
          height={3}
          fill={(column + row) % 2 === 0 ? 'var(--ink-muted)' : 'transparent'}
        />
      ))
    )}
  </g>
);

/** The lap-chart fields this chart reads — a structural subset of
 *  RaceStoryPack, so the live race page shell can feed the SAME chart its
 *  building running-order window without forking the grammar. */
export type LapChartStory = Pick<RaceStoryPack, 'lapChart' | 'inflections'> & Partial<Pick<RaceStoryPack, 'cautions' | 'bryce'>>;

/* ---------- yellow flags on the lap chart (round 2, intersections) ----------
 * Each full-course caution from the official Results-PDF caution summary, as a
 * faint yellow band behind every car's line from the lap it came out to the
 * last lap under yellow. The band's right edge is the restart, where the order
 * shuffles. Switch `lapyellow`: on (default) | off. */

export interface YellowSpan {
  number: number;
  fromLap: number;
  toLap: number;
  restartLap: number | null;
  ranToFlag: boolean;
  category: string;
}

export const yellowSpansFor = (story: LapChartStory, totalLaps: number): YellowSpan[] => {
  if (switchValue('lapyellow') === 'off') return [];
  const events = story.cautions?.events ?? [];
  return events
    .filter((event) => event.startLap !== null && event.endLap !== null && event.startLap >= 1 && event.startLap <= totalLaps)
    .map((event, index) => ({
      number: event.cautionNumber ?? index + 1,
      fromLap: event.startLap as number,
      toLap: Math.min(Math.max(event.endLap as number, event.startLap as number), totalLaps),
      restartLap: event.restartLap,
      ranToFlag: event.ranToFlag,
      category: event.category
    }));
};

const yellowLapsCopy = (span: YellowSpan) =>
  span.fromLap === span.toLap ? `lap ${span.fromLap}` : `laps ${span.fromLap} to ${span.toLap}`;

/** Live-shell layer for a race still running: caution spans shade as they
 *  happen and the checkered tick stays down until the flag. Absent (every
 *  debrief page), rendering is exactly as before. */
export interface LapChartBuildingLayer {
  cautionSpans: Array<{ fromLap: number; toLap: number }>;
}

export const LapChart = ({ story, building }: { story: LapChartStory; building?: LapChartBuildingLayer }) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [focusedDriver, setFocusedDriver] = useState<string | null>(null);
  const [tip, setTip] = useState<ChartTip | null>(null);
  const dotTipActive = useRef(false);
  /* Round 9: a tap reads a line or a gold moment as hover does; a tap elsewhere lets go. */
  const tap = useTapPreview();

  const { totalLaps, fieldSize, drivers } = story.lapChart;
  const height = Math.max(280, Math.min(420, Math.round(width * 0.34)));
  /* The end labels ("Bryce P10") live in the right gutter. On phones they used
   * to left-anchor past the plot's edge and the SVG clip ate their last digit —
   * P10 read "P1", P21 read "P2". The fix reserves a wider phone gutter INSIDE
   * the clip and right-anchors the full label to a fixed inset from the SVG
   * edge, so no digit can ever fall outside the viewport (FABLE_LESSONS #8). */
  const phone = width < 560;
  const endLabelEdgePad = 8;
  const margin = { top: 16, right: phone ? 88 : 120, bottom: 30, left: 42 };
  const plotWidth = Math.max(width - margin.left - margin.right, 80);
  const plotHeight = height - margin.top - margin.bottom;
  const x = (lap: number) => margin.left + ((lap - 1) / Math.max(totalLaps - 1, 1)) * plotWidth;
  const y = (position: number) => margin.top + ((position - 1) / Math.max(fieldSize - 1, 1)) * plotHeight;
  const lapFromX = (px: number) => Math.round(((px - margin.left) / plotWidth) * Math.max(totalLaps - 1, 1) + 1);

  const positionAt = useMemo(() => {
    const maps = new Map<string, Map<number, number>>();
    for (const driver of drivers) maps.set(driver.driverId, new Map(driver.laps));
    return maps;
  }, [drivers]);

  const bryce = drivers.find((driver) => driver.isBryce) ?? null;
  const winner = drivers.find((driver) => driver.finishPosition === 1) ?? null;

  /* Archived races only: the live shell draws its own building spans. */
  const yellows = useMemo(() => (building ? [] : yellowSpansFor(story, totalLaps)), [building, story, totalLaps]);
  const [activeYellow, setActiveYellow] = useState<number | null>(null);
  const yellowAt = (lap: number) => yellows.find((span) => lap >= span.fromLap && lap <= span.toLap) ?? null;
  const yellowLeft = (span: YellowSpan) => Math.max(x(Math.max(span.fromLap - 0.5, 1)), margin.left);
  const yellowRight = (span: YellowSpan) => Math.min(x(Math.min(span.toLap + 0.5, totalLaps)), width - margin.right);

  const xTicks = useMemo(() => {
    const step = width < 560 ? (totalLaps > 40 ? 15 : 10) : 5;
    const ticks = [1];
    for (let lap = step; lap < totalLaps - step / 2; lap += step) ticks.push(lap);
    ticks.push(totalLaps);
    return ticks;
  }, [totalLaps, width]);
  const yTicks = [1, 5, 10, 15, 20, 25].filter((tick) => tick <= fieldSize);

  const clearHover = () => {
    setFocusedDriver(null);
    setActiveYellow(null);
    if (!dotTipActive.current) setTip(null);
  };

  /* A caution reads like any mark: its number and cause, its laps, and the restart. */
  const showYellow = (span: YellowSpan): string => {
    setFocusedDriver(null);
    setActiveYellow(span.number);
    const cause = span.category ? span.category.toLowerCase() : null;
    setTip({
      x: (yellowLeft(span) + yellowRight(span)) / 2,
      y: margin.top,
      title: `Caution ${span.number}${cause ? `: ${cause}` : ''}`,
      detail: `Under yellow ${yellowLapsCopy(span)} · ${
        span.ranToFlag ? 'ran to the flag' : span.restartLap !== null ? `green again on lap ${span.restartLap}` : 'restart not recorded'
      }`
    });
    return `yellow-${span.number}`;
  };

  const onMove = (event: React.MouseEvent<Element>): string | null => {
    if (dotTipActive.current) return null;
    const bounds = svgRef.current?.getBoundingClientRect();
    if (!bounds) return null;
    const mouseX = event.clientX - bounds.left;
    const mouseY = event.clientY - bounds.top;
    if (mouseX < margin.left - 8 || mouseX > width - margin.right + 8 || mouseY < margin.top - 8 || mouseY > height - margin.bottom + 8) {
      clearHover();
      return null;
    }
    const lap = Math.min(Math.max(lapFromX(mouseX), 1), totalLaps);
    /* Above the plot's top line is the flags' strip: there, a caution reads first. */
    const yellowHere = yellowAt(lap);
    if (yellowHere && mouseY < margin.top + 2) return showYellow(yellowHere);
    let best: { driver: RaceStoryLapDriver; position: number; distance: number } | null = null;
    for (const driver of drivers) {
      const position = positionAt.get(driver.driverId)?.get(lap);
      if (position === undefined) continue;
      const distance = Math.abs(y(position) - mouseY);
      if (!best || distance < best.distance) best = { driver, position, distance };
    }
    if (!best || best.distance > 26) {
      /* Off every line but inside a yellow band: read the caution. */
      if (yellowHere) return showYellow(yellowHere);
      clearHover();
      return null;
    }
    setFocusedDriver(best.driver.driverId);
    setActiveYellow(null);
    const underYellow = yellowAt(lap) !== null;
    const lastLap = best.driver.laps[best.driver.laps.length - 1]?.[0] ?? totalLaps;
    const statusText =
      best.driver.status && !['running', 'unknown'].includes(best.driver.status) ? best.driver.status : null;
    const outcomeText =
      lastLap < totalLaps
        ? `out on lap ${lastLap}${statusText ? ` · ${statusText}` : ''}`
        : best.driver.finishPosition !== null
          ? `finished P${best.driver.finishPosition}`
          : null;
    setTip({
      x: x(lap),
      y: y(best.position),
      title: best.driver.driverName,
      detail: [
        best.driver.carNumber ? `car ${best.driver.carNumber}` : null,
        `P${best.position} on lap ${lap}${underYellow ? ', under yellow' : ''}`,
        outcomeText
      ]
        .filter(Boolean)
        .join(' · ')
    });
    return `${best.driver.driverId}-${lap}`;
  };

  const lineFor = (driver: RaceStoryLapDriver) => driver.laps.map(([lap, position]) => `${x(lap)},${y(position)}`).join(' ');

  return (
    <div ref={ref} style={{ width: '100%', position: 'relative' }}>
      {width > 0 ? (
        <svg
          ref={svgRef}
          width={width}
          height={height}
          role="img"
          aria-label="Running position of every car, lap by lap"
          {...tap.surface({ find: onMove, clear: clearHover })}
        >
          {/* Live shell only: caution spans shade as they happen (same quiet
              wash as the Live page's gap chart). Never present on a debrief. */}
          {(building?.cautionSpans ?? []).map((span, index) => {
            const left = Math.max(x(Math.max(span.fromLap - 0.5, 1)), margin.left);
            const right = Math.min(x(Math.min(span.toLap + 0.5, totalLaps)), width - margin.right);
            return (
              <rect
                key={`caution-${index}`}
                x={left}
                y={margin.top}
                width={Math.max(right - left, 2)}
                height={plotHeight}
                fill="var(--status-warn-dot)"
                opacity={0.1}
              />
            );
          })}
          {/* Yellow flags (archived races): a wash from the lap the caution came
              out to its last lap under yellow, a flag tab in the top margin, and
              a hairline at the band's right edge where the field went green. */}
          {yellows.map((span) => {
            const left = yellowLeft(span);
            const right = yellowRight(span);
            const active = activeYellow === span.number;
            return (
              <g key={`yellow-${span.number}`} className={`lap-yellow${active ? ' lap-yellow--active' : ''}`} aria-hidden>
                <rect className="lap-yellow__wash" x={left} y={margin.top} width={Math.max(right - left, 2)} height={plotHeight} />
                <rect className="lap-yellow__tab" x={left} y={margin.top - 7} width={Math.max(right - left, 2)} height={4} rx={1} />
                {span.ranToFlag ? null : (
                  <line className="lap-yellow__green" x1={right} x2={right} y1={margin.top - 7} y2={margin.top + plotHeight} />
                )}
              </g>
            );
          })}
          {yTicks.map((tick) => (
            <g key={tick}>
              <line x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} stroke="var(--grid-hairline)" />
              <text
                x={margin.left - 8}
                y={y(tick)}
                textAnchor="end"
                dominantBaseline="middle"
                fill="var(--ink-muted)"
                fontFamily={chartFont}
                fontSize={12}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                P{tick}
              </text>
            </g>
          ))}
          {xTicks.map((tick) => (
            <g key={tick}>
              <text
                x={x(tick)}
                y={height - 10}
                textAnchor="middle"
                fill="var(--ink-muted)"
                fontFamily={chartFont}
                fontSize={12}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {tick}
              </text>
            </g>
          ))}
          <text x={margin.left - 8} y={height - 10} textAnchor="end" fill="var(--ink-muted)" fontFamily={chartFont} fontSize={12}>
            lap
          </text>
          {/* The checkered tick marks a FINISHED distance; a building chart's
              right edge is "now", so the tick stays down until the flag. */}
          {building ? null : <CheckeredTick x={x(totalLaps) + 13} y={height - 20} />}

          {/* rivals first, teammates above them, Bryce last (paint order = read order) */}
          {drivers
            .filter((driver) => !driver.isBryce)
            .map((driver) => {
              const focused = focusedDriver === driver.driverId;
              const lastLap = driver.laps[driver.laps.length - 1];
              const retiredEarly = lastLap !== undefined && lastLap[0] < totalLaps;
              return (
                <g
                  key={driver.driverId}
                  style={{ opacity: focusedDriver !== null && !focused ? 0.45 : 1, transition: 'opacity 150ms ease' }}
                >
                  <polyline
                    points={lineFor(driver)}
                    fill="none"
                    stroke={focused ? 'var(--ink-primary)' : driver.isTeammate ? teammateInk : rivalInk}
                    strokeWidth={focused ? 2 : 1.25}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    style={{ transition: 'stroke 150ms ease' }}
                  />
                  {retiredEarly ? (
                    <circle
                      cx={x(lastLap[0])}
                      cy={y(lastLap[1])}
                      r={3}
                      fill="var(--surface-1)"
                      stroke={focused ? 'var(--ink-primary)' : 'var(--ink-muted)'}
                      strokeWidth={1.4}
                    />
                  ) : null}
                </g>
              );
            })}
          {bryce && bryce.laps.length > 0 ? (
            <>
              <polyline
                points={lineFor(bryce)}
                fill="none"
                stroke="var(--ink-primary)"
                strokeWidth={2.4}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              <circle
                cx={x(bryce.laps[bryce.laps.length - 1][0])}
                cy={y(bryce.laps[bryce.laps.length - 1][1])}
                r={4.6}
                fill="var(--bryce)"
                stroke="var(--surface-1)"
                strokeWidth={1.5}
              />
              {(() => {
                const [endLap, endPosition] = bryce.laps[bryce.laps.length - 1];
                const finishLabel = `Bryce P${bryce.finishPosition ?? endPosition}`;
                if (endLap >= totalLaps || building) {
                  return (
                    <text
                      x={phone ? width - endLabelEdgePad : x(totalLaps) + 20}
                      y={y(endPosition)}
                      textAnchor={phone ? 'end' : 'start'}
                      dominantBaseline="middle"
                      fill="var(--ink-primary)"
                      fontFamily={chartFont}
                      fontSize={12}
                      fontWeight={650}
                      style={{ fontVariantNumeric: 'tabular-nums' }}
                    >
                      {finishLabel}
                    </text>
                  );
                }
                /* A day that ended early: the label sits at the end of his line,
                   not in the finish gutter, where it would read as his running
                   place at the flag (Detroit 2024: out on lap 3, classified P20). */
                const completed = story.bryce?.lapsCompleted ?? endLap;
                const outLap = Math.min(completed + 1, totalLaps);
                const flip = x(endLap) > margin.left + plotWidth * 0.6;
                return (
                  <text
                    x={x(endLap) + (flip ? -10 : 10)}
                    y={y(endPosition) - 13}
                    textAnchor={flip ? 'end' : 'start'}
                    dominantBaseline="middle"
                    fill="var(--ink-primary)"
                    stroke="var(--surface-1)"
                    strokeWidth={4}
                    paintOrder="stroke"
                    strokeLinejoin="round"
                    fontFamily={chartFont}
                    fontSize={12}
                    fontWeight={650}
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {finishLabel}, out on lap {outLap}
                  </text>
                );
              })()}
            </>
          ) : null}
          {winner && !winner.isBryce && width >= 560 ? (
            <text
              x={x(totalLaps) + 20}
              y={y(1)}
              dominantBaseline="middle"
              fill="var(--ink-muted)"
              fontFamily={chartFont}
              fontSize={12}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {winner.driverName.split(' ').slice(-1)[0]} P1
            </text>
          ) : null}

          {/* Bryce inflection moments: gold-marked, hoverable */}
          {bryce
            ? story.inflections.map((moment) => (
                <g key={`${moment.lap}-${moment.toPosition}`}>
                  <circle
                    cx={x(moment.lap)}
                    cy={y(moment.toPosition)}
                    r={4}
                    fill="var(--bryce)"
                    stroke="var(--surface-1)"
                    strokeWidth={1.5}
                  />
                  <circle
                    cx={x(moment.lap)}
                    cy={y(moment.toPosition)}
                    r={11}
                    fill="transparent"
                    {...tap.target(`moment-${moment.lap}-${moment.toPosition}`, {
                      show: () => {
                        dotTipActive.current = true;
                        setFocusedDriver(null);
                        setTip({
                          x: x(moment.lap),
                          y: y(moment.toPosition),
                          title: `Lap ${moment.lap}`,
                          detail: `P${moment.fromPosition ?? '—'} → P${moment.toPosition}${triggerCopy[moment.trigger] ? ` · ${triggerCopy[moment.trigger]}` : ''}`
                        });
                      },
                      hide: () => {
                        dotTipActive.current = false;
                        setTip(null);
                      }
                    })}
                  />
                </g>
              ))
            : null}
        </svg>
      ) : null}
      {tip ? <ChartTipCard tip={tip} width={width} tap={tap} /> : null}
    </div>
  );
};

const LapChartCard = ({
  story,
  mover,
  resultsFieldSize = null
}: {
  story: RaceStoryPack;
  mover: { name: string; gain: number } | null;
  /** Cars in the official results. More than the chart draws when a car never
   *  completed a lap (out on lap 1, or a non-starter), and the legend says so. */
  resultsFieldSize?: number | null;
}) => {
  const coarse = useCoarsePointer();
  const undrawn = resultsFieldSize !== null ? resultsFieldSize - story.lapChart.fieldSize : 0;
  const undrawnNote =
    undrawn > 0
      ? ` · ${undrawn === 1 ? 'one car' : `${restartCountWord(undrawn)} cars`} of ${resultsFieldSize} never completed a lap, so ${undrawn === 1 ? 'it isn’t' : 'they aren’t'} drawn`
      : '';
  const hasBryceLine = story.bryce.inLapChart;
  const yellowNote = yellowSpansFor(story, story.lapChart.totalLaps).length > 0 ? ' · yellow bands are full-course cautions' : '';
  const teammateCount = story.lapChart.drivers.filter((driver) => driver.isTeammate).length;
  /* Zero-lap day (lap-1 contact): with no Bryce line to draw, the legend itself
   * must lead with WHY, or the empty ink reads as "Bryce is missing" (Jack's
   * review). The reason is the official status the hero already carries; the lap
   * is the first one he never completed. */
  const bryceStatus = asString(story.bryce.status);
  const endedOnLap = (story.bryce.lapsCompleted ?? 0) + 1;
  const zeroLapReason = bryceStatus ? `${bryceStatus.charAt(0).toUpperCase()}${bryceStatus.slice(1)}` : 'A first-lap incident';
  return (
    <Card
      title="The race, lap by lap"
      action={
        <SourcePill
          title="Full-field lap chart"
          entries={[
            {
              label: 'Official lap chart · every car',
              path: 'data/career/career.dataset.json',
              note: `Running order at each of ${story.lapChart.totalLaps} laps for all ${story.lapChart.fieldSize} cars, from the official lap chart.`
            },
            {
              label: 'Inflection moments',
              path: 'analysis/indy-nxt-race-lap-section-enhancement/output/race_lap_inflection_points.csv',
              note: 'Bryce position swings with their lap trigger (green-flag move, caution shuffle, restart).'
            }
          ]}
          caveats={story.caveats}
        />
      }
    >
      {hasBryceLine ? (
        <p className="caption caption--secondary" style={{ margin: '0 0 10px' }}>
          Bryce in ink with gold moments{teammateCount > 0 ? ` · ${story.teamContext?.teamName ?? 'team'} cars in darker grey` : ''} · the
          field in light grey · ○ marks a day that ended early{yellowNote}{undrawnNote} · {coarse ? 'tap any line' : 'hover any line'}
        </p>
      ) : (
        /* Fact first: the legend explains the missing ink so it never reads as
           "Bryce is missing." The hero already carries the official status. */
        <p className="caption caption--secondary" style={{ margin: '0 0 10px' }}>
          {zeroLapReason} ended Bryce’s race on lap {endedOnLap}, so the chart shows the rest of the field’s day. ○ marks a car
          that ended early{yellowNote} · {coarse ? 'tap any line' : 'hover any line'}
        </p>
      )}
      {hasBryceLine ? (
        <LapChart story={story} />
      ) : (
        <div style={{ opacity: 0.55 }}>
          <LapChart story={story} />
        </div>
      )}
      {(() => {
        const bryceLaps = story.lapChart.drivers.find((driver) => driver.isBryce)?.laps.length ?? 0;
        const battle = story.battles[0];
        const meaningful = battle && bryceLaps > 0 && battle.lapsAdjacent >= Math.max(6, Math.round(bryceLaps * 0.15));
        return (
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--ink-secondary)', display: 'grid', gap: 3 }}>
            {meaningful ? (
              <span>
                Closest company: {battle.driverName}, within one spot for {battle.lapsAdjacent} laps
                {battle.swaps >= 2 ? `, trading places ${battle.swaps} times` : ''}.
              </span>
            ) : null}
            {mover && mover.gain > 0 ? (
              <span>
                {/^bryce/i.test(mover.name)
                  ? `Nobody climbed further up the lap chart than Bryce: ${mover.gain} spots.`
                  : `Biggest climber on the day: ${mover.name}, up ${mover.gain} spots on the lap chart.`}
              </span>
            ) : null}
          </div>
        );
      })()}
    </Card>
  );
};

/* ---------- the day: conditions and race character, real numbers ---------- */

const DayTile = ({ label, value, note }: { label: string; value: ReactNode; note?: string | null }) => (
  <div className="stat">
    <span className="caption">{label}</span>
    <span className="tnum" style={{ fontSize: 19, fontWeight: 620, letterSpacing: '-0.01em' }}>
      {value}
    </span>
    {note ? <span style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>{note}</span> : null}
  </div>
);

/* ---------- INDY NXT: the race's weather minute by minute ---------- */

const degF = (c: number | null | undefined) => (typeof c === 'number' && Number.isFinite(c) ? Math.round((c * 9) / 5 + 32) : null);
const mphOf = (kph: number | null | undefined) => (typeof kph === 'number' && Number.isFinite(kph) ? Math.round(kph / 1.609344) : null);
const SKY_WORDS: Record<string, string> = { clear: 'Clear', partly: 'Partly cloudy', overcast: 'Overcast', rain: 'Rain', storm: 'Thunderstorm' };

/** The quiet strip across the race window: track temperature (dark) and air (light) minute by minute, green flag to
 *  checkered flag, with a tick under each minute it rained. Loads the race's minute file. */
const MinuteStrip = ({ file, minute }: { file: WeatherMinuteFile | null; minute: UiRaceWeatherMinute }) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const rows = file ? file.minutes.filter((m) => m.inSession) : [];
  const W = Math.max(200, width || 0);
  const H = 56;
  const label = `Track and air temperature minute by minute from the green flag at ${clockOf(Date.parse(minute.window.start), minute.timezone)} to the checkered flag`;
  const has = (key: 'trackC' | 'airC') => rows.some((m) => typeof m[key] === 'number');
  // one element throughout, so its measured width holds while the file loads
  if (!file || rows.length < 2 || (!has('trackC') && !has('airC'))) {
    return (
      <div ref={ref} className="minute-wx__strip" data-minute-strip="loading">
        <div style={{ height: H + 20 }} aria-hidden />
      </div>
    );
  }
  const x = (i: number) => (i / (rows.length - 1)) * (W - 2) + 1;
  // each line on its own band and scale (at least 2 °C tall, so a sensor's tenth never reads as a swing)
  const line = (key: 'trackC' | 'airC', y0: number, y1: number) => {
    const values = rows.map((m) => m[key]).filter((v): v is number => typeof v === 'number');
    if (!values.length) return '';
    const mid = (Math.min(...values) + Math.max(...values)) / 2;
    const span = Math.max(2, Math.max(...values) - Math.min(...values));
    const y = (c: number) => y1 - ((c - (mid - span / 2)) / span) * (y1 - y0);
    return rows
      .map((m, i) => (typeof m[key] === 'number' ? `${i === 0 || typeof rows[i - 1][key] !== 'number' ? 'M' : 'L'}${x(i).toFixed(1)},${y(m[key] as number).toFixed(1)}` : ''))
      .join('');
  };
  // a radar minute is rainy when the radar saw rain over the track; elsewhere the airport's amount or its report
  const rainy = rows.map((m) =>
    m.precipSrc === RADAR_SRC ? (m.radarMmH ?? 0) >= 0.1 : (m.precipMm ?? 0) > 0 || Boolean(m.rainCode && /(RA|SN|UP|PL|GR|GS)/.test(m.rainCode))
  );
  const step = (W - 2) / (rows.length - 1);
  // the rainy minutes as runs [first, last], one band each
  const runs: Array<[number, number]> = [];
  rainy.forEach((wet, i) => {
    if (!wet) return;
    const last = runs.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else runs.push([i, i]);
  });
  return (
    <div ref={ref} className="minute-wx__strip" data-minute-strip>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        <path d={line('trackC', 3, 22)} fill="none" stroke="var(--ink-secondary)" strokeWidth={1.5} />
        <path d={line('airC', 28, 46)} fill="none" stroke="var(--ink-muted)" strokeWidth={1.25} strokeOpacity={0.75} />
        {runs.map(([a, b]) => (
          <rect key={a} x={Math.max(0, x(a) - step / 2)} y={H - 5} width={Math.min(W, x(b) + step / 2) - Math.max(0, x(a) - step / 2)} height={4} fill="var(--seq-550)" fillOpacity={0.55} />
        ))}
      </svg>
      <div className="minute-wx__axis caption">
        <span>{clockOf(Date.parse(minute.window.start), minute.timezone)}</span>
        <span>
          <span className="minute-wx__key minute-wx__key--track" /> track <span className="minute-wx__key minute-wx__key--air" /> air
          {rainy.some(Boolean) ? (
            <>
              {' '}
              <span className="minute-wx__key minute-wx__key--rain" /> rain, {rainy.filter(Boolean).length} minutes
            </>
          ) : null}
        </span>
        <span>{clockOf(Date.parse(minute.window.end) - 60000, minute.timezone)}</span>
      </div>
    </div>
  );
};

/** One end of the race: track, air, wind, rain and sky at the green flag or the checkered flag. */
const MinuteEnd = ({ label, snap, timezone }: { label: string; snap: UiWeatherMinuteSnapshot | null; timezone: string }) => {
  if (!snap) return null;
  const mph = mphOf(snap.windKph);
  const gust = mphOf(snap.gustKph);
  const cells = [
    degF(snap.trackC) !== null ? `track ${degF(snap.trackC)}°F` : null,
    degF(snap.airC) !== null ? `air ${degF(snap.airC)}°F` : null,
    mph !== null ? (mph <= 0 ? 'calm' : `wind ${formatWind(mph, windCardinal(snap.windDirDeg))}${gust !== null && gust > mph + 4 ? `, gusts ${gust}` : ''}`) : null,
    snap.rainMmH !== null && snap.rainMmH >= 0.1 ? `rain ${snap.rainMmH.toFixed(1)} mm an hour` : 'no rain',
    snap.sky ? (SKY_WORDS[snap.sky] ?? snap.sky).toLowerCase() : null
  ].filter(Boolean);
  return (
    <p className="minute-wx__end tnum">
      <span className="minute-wx__end-label">
        {label} {clockOf(Date.parse(snap.t), timezone)}
      </span>
      {cells.join(' · ')}
    </p>
  );
};

/** The sources of the race's figures, grouped: "Track and air measured at the track; wind, rain and sky measured at
 *  Indianapolis International, 14 km away." A minority source names its minutes. */
const minuteSources = (m: UiRaceWeatherMinute): string =>
  groupedSources([
    ['track', summarySourceWords(m.track.src, m)],
    ['air', summarySourceWords(m.air.src, m)],
    ['wind', summarySourceWords(m.wind.src, m)],
    ['rain', summarySourceWords(m.precip.src, m)],
    ['sky', summarySourceWords(m.sky.src, m)]
  ]);

/** Year-over-year conditions line: this visit against Bryce's previous race at
 *  the same venue, in the dossier's per-value glyph grammar (neutral-ink ▲▽
 *  deltas). It sits under the day's tiles, so a reading the tile above already
 *  shows (same rounded value) is named rather than repeated; a reading that
 *  differs from the tile (the dossier's own join) keeps its value. Renders only
 *  when the venue has been visited at least twice. */
const YoYConditionsStrip = ({
  venue,
  visit,
  shown,
  raceWindow = null
}: {
  venue: UiVenueDossierVenue;
  visit: UiVenueDossierVisit;
  /** What the tiles above already print, for the de-duplication. */
  shown: { tempF: number | null; humidityPct: number | null; windMph: number | null };
  /** Both races' weather over their race windows (careerLab.raceWeather), the tiles' own source: when given, the
   *  strip compares those, so the page reads one window and one source throughout (no humidity: that source has none). */
  raceWindow?: { here: UiRaceWeather; prior: UiRaceWeather } | null;
}) => {
  const prior = venue.visits.find((candidate) => candidate.sessionId === visit.deltaVsPrior?.priorSessionId) ?? null;
  const dossierHere = visit.conditions;
  const dossierDelta = visit.deltaVsPrior;
  if (!dossierDelta || (!dossierHere && !raceWindow)) return null;
  const fOf = (c: number | null) => (c === null ? null : Math.round((c * 9) / 5 + 32));
  const mphOf = (k: number | null) => (k === null ? null : Math.round(k / 1.609344));
  const diff = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);
  const here = raceWindow
    ? { ambientTempF: fOf(raceWindow.here.tempC), humidityPct: null, windSpeedMph: mphOf(raceWindow.here.windKph), windCardinal: windCardinal(raceWindow.here.windFromDeg) }
    : dossierHere!;
  const d = raceWindow
    ? { ...dossierDelta, tempDeltaF: diff(fOf(raceWindow.here.tempC), fOf(raceWindow.prior.tempC)), humidityDeltaPct: null, windSpeedDeltaMph: diff(mphOf(raceWindow.here.windKph), mphOf(raceWindow.prior.windKph)) }
    : dossierDelta;

  const segments: ReactNode[] = [];
  if (here.ambientTempF !== null) {
    const same = shown.tempF !== null && Math.round(here.ambientTempF) === shown.tempF;
    segments.push(
      <span key="temp" className="row" style={{ gap: 4, alignItems: 'center' }}>
        <span className="tnum">{same ? 'air' : `${here.ambientTempF}°F`}</span>
        <FactDelta delta={d.tempDeltaF} unit="°" />
      </span>
    );
  }
  if (here.humidityPct !== null) {
    const same = shown.humidityPct !== null && Math.round(here.humidityPct) === Math.round(shown.humidityPct);
    segments.push(
      <span key="humidity" className="row" style={{ gap: 4, alignItems: 'center' }}>
        <span className="tnum">{same ? 'humidity' : `${Math.round(here.humidityPct)}%`}</span>
        <FactDelta delta={d.humidityDeltaPct} />
      </span>
    );
  }
  if (here.windSpeedMph !== null) {
    const same = shown.windMph !== null && Math.round(here.windSpeedMph) === shown.windMph;
    segments.push(
      <span key="wind" className="row" style={{ gap: 4, alignItems: 'center' }}>
        {/* Value + speed delta only; the from→to reads across the year labels,
            so the swing mini-arrows are gone (Jack's review). Calm at 0 mph.
            The cardinal stays even when the speed is the tile's: the tiles
            don't carry the direction. */}
        <span className="tnum">
          {same ? `wind${here.windCardinal && here.windSpeedMph > 0 ? ` from the ${here.windCardinal}` : ''}` : formatWind(here.windSpeedMph, here.windCardinal)}
        </span>
        <FactDelta delta={d.windSpeedDeltaMph} unit=" mph" />
      </span>
    );
  }

  /* "vs 2026" under a 2026 race reads as a typo on a double-header weekend;
     name the race when the prior visit is the same year. */
  const priorName =
    prior && prior.seasonYear === visit.seasonYear && prior.raceInYearIndex !== null
      ? `${d.priorSeasonYear} Race ${prior.raceInYearIndex}`
      : `${d.priorSeasonYear} race`;

  return (
    <div className="race-day__yoy">
      <span className="caption">
        Against his{' '}
        {prior ? (
          <Link to={prior.raceHref} className="navlink" style={{ padding: 0, color: 'var(--link)', fontSize: 'inherit' }}>
            {priorName}
          </Link>
        ) : (
          priorName
        )}{' '}
        here
      </span>
      <div className="row row--wrap" style={{ gap: 10, marginTop: 6, fontSize: 14, color: 'var(--ink-secondary)', alignItems: 'center' }}>
        {segments.length > 0
          ? segments.flatMap((segment, index) =>
              index > 0
                ? [
                    <span key={`dot-${index}`} aria-hidden style={{ color: 'var(--ink-muted)' }}>
                      ·
                    </span>,
                    segment
                  ]
                : [segment]
            )
          : 'no near-track reading on file'}
      </div>
    </div>
  );
};

const TheDay = ({ story, pack, venue, visit }: { story: RaceStoryPack; pack: ArchiveEntry['pack']; venue: UiVenueDossierVenue | null; visit: UiVenueDossierVisit | null }) => {
  /* The weather tiles read the race window (careerLab.raceWeather, its official start to its end), the same window
     and source as the 3D track's caption, so the page gives one reading; the race-hour story weather only where the
     block has no row for this race. */
  const raceWeather = uiDataPackage.screens.careerLab.raceWeather ?? {};
  const rw: UiRaceWeather | null = raceWeather[story.sessionId] ?? null;
  const scene = rw ? sceneWeatherFor(story.sessionId) : null;
  const call = rw ? wetDryCall(rw) : null;
  /* INDY NXT: the race window minute by minute (measured at the track or the nearest airport where it was); its
     minute file loads for the strip. Every other series: the hourly model's average over the race. */
  const minute = rw?.grain === 'minute' ? rw.minute ?? null : null;
  const { file: minuteFile } = useWeatherMinuteFile(minute ? story.sessionId : null);
  /* The race record's copy of the summary is for the first paint; once the minute file is in, its own precipitation
     figures (radar over the track where the scans cover the race) name the rain's source and amount. */
  const minuteNow = minute && minuteFile?.summary?.precip ? { ...minute, precip: minuteFile.summary.precip } : minute;
  const weather = rw
    ? {
        ambientTempC: rw.tempC,
        windSpeedKph: rw.windKph,
        windGustKph: rw.gustKph,
        humidityPct: null as number | null,
        precipitationMm: minuteFile?.summary?.precip && minuteFile.summary.precip.totalMm !== null ? Math.round(minuteFile.summary.precip.totalMm * 10) / 10 : rw.rainMm,
        conditionRaw: scene ? (scene.skyWords ?? { clear: 'clear', partly: 'partly cloudy', overcast: 'overcast', rain: 'rain', storm: 'thunderstorm' }[scene.sky]) : null,
        source: rw.source.name,
        caveat: minute
          ? `Minute by minute over the race window (${rw.window.start.slice(11)} to ${rw.window.end.slice(11)} local). ${minuteSources(minuteNow ?? minute)}${call ? ` Wet or dry: ${call.words} (${call.tierWords}).` : ''}`
          : `Hourly model average over the race window (${rw.window.start.slice(11)} to ${rw.window.end.slice(11)} local), not track temperature.${call && call.tier !== 'modelled' ? ` Wet or dry: ${call.tierWords}.${rw.observed?.summary ? ` ${rw.observed.summary}` : ''}` : ''}`
      }
    : story.weather;
  const context = pack.raceContext;
  const leader = asString(context?.topLeader);
  const leaderShare = asNumber(context?.topLeaderShare);
  const incidents = asNumber(context?.sessionIncidentCount);
  const bryceIncidents = asNumber(context?.bryceIncidentCount);
  const cautions = story.cautions;
  /* The caution tile's note: counted facts, and the two things the big "2"
     hides — that those cautions are a SUBSET of the race-wide incidents, and
     that the yellow laps are a fraction of the whole race (design review). Both
     denominators render when we have them; the cause clause never turns a tie
     into a verdict ("1 contact, 1 debris", not "mostly contact"). */
  const cautionTileNote = (() => {
    if (!cautions || cautions.count <= 0) return null;
    const causes = causeClause(cautions.categories, ', ');
    const total = cautions.totalRaceLaps;
    const clauses = [
      incidents !== null && incidents >= cautions.count
        ? `${cautions.count} of ${incidents} recorded incident${incidents === 1 ? '' : 's'} brought out a full-course caution`
        : `${cautions.count} full-course caution${cautions.count === 1 ? '' : 's'}`,
      total !== null
        ? `${cautions.lapsUnderYellow} of ${total} laps under yellow`
        : `${cautions.lapsUnderYellow} lap${cautions.lapsUnderYellow === 1 ? '' : 's'} under yellow`,
      causes
    ].filter(Boolean);
    return clauses.join(' · ');
  })();
  const tempF = weather?.ambientTempC !== null && weather ? Math.round((weather.ambientTempC * 9) / 5 + 32) : null;
  const windMph = weather?.windSpeedKph !== null && weather ? Math.round(weather.windSpeedKph / 1.609344) : null;
  const gustMph = weather?.windGustKph !== null && weather ? Math.round(weather.windGustKph / 1.609344) : null;
  const sky = weather?.conditionRaw ? weather.conditionRaw.replaceAll('_', ' ') : null;
  const rainMm = weather?.precipitationMm ?? null;
  if (!weather && !leader && incidents === null && !(cautions && cautions.count > 0)) return null;

  return (
    <Card
      title={
        <>
          <Flag size={15} aria-hidden />
          The day
        </>
      }
      action={
        <SourcePill
          title="Race-day conditions and character"
          entries={[
            minute
              ? {
                  label: 'Race weather · minute by minute',
                  path: `public/${minute.file}`,
                  note: `${minuteSources(minuteNow ?? minute)} Trackside: the INDYCAR timing feed's sensors (RaceTools replay files). Radar: NOAA MRMS precipitation rate over the circuit every two minutes, via AWS Open Data. Airport: NOAA ASOS one-minute data and METAR reports, via the Iowa Environmental Mesonet. Modeled: NOAA HRRR via Open-Meteo, and BryceCast's track-surface model.`
                }
              : {
                  label: rw ? 'Race weather · hourly model average' : 'Race weather · race hour',
                  path: rw ? 'data/career/reports/career-race-weather-report.json' : 'data/career/career.dataset.json',
                  note: weather?.source ?? 'Modeled weather (ECMWF IFS via Open-Meteo).'
                },
            {
              label: 'Leader and incident context',
              path: 'analysis/indy-nxt-discovery/output/deep_dive/tables/leader_lap_context.csv',
              note: 'Leader share from the official leader-lap summary; incident counts from official race reports.'
            },
            ...(cautions && cautions.count > 0
              ? [
                  {
                    label: 'Full-course cautions',
                    path: 'analysis/caution-atlas/output/tables/caution_by_race.csv',
                    note: 'Caution count, laps under yellow, and official causes from the Results-PDF caution summary. Counts only.'
                  }
                ]
              : [])
          ]}
          caveats={weather ? [weather.caveat] : undefined}
        />
      }
    >
      {/* Every tile carries a note line so the row reads level (Jack's review). */}
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(128px, 1fr))', gap: 16 }}>
        {leader && leaderShare !== null ? (
          <DayTile label={`${leader} led`} value={`${Math.round(leaderShare * 100)}%`} note="of all laps" />
        ) : null}
        {incidents !== null ? (
          <DayTile
            label="Incidents race-wide"
            value={incidents}
            note={
              bryceIncidents !== null && bryceIncidents > 0
                ? `${bryceIncidents} involving Bryce`
                : incidents === 0
                  ? 'a clean one'
                  : 'none involving Bryce'
            }
          />
        ) : null}
        {cautions && cautions.count > 0 ? (
          <DayTile label="Full-course cautions" value={cautions.count} note={cautionTileNote} />
        ) : null}
        {minute && degF(rw?.trackC) !== null ? (
          <DayTile
            label="Track temperature"
            value={`${degF(rw?.trackC)}°F`}
            note={`${degF(minute.track.minC)}–${degF(minute.track.maxC)}°F over the race${minute.track.basis === 'modeled' ? ', modeled' : ''}`}
          />
        ) : null}
        {tempF !== null ? (
          <DayTile
            label="Air temperature"
            value={`${tempF}°F`}
            note={
              minute
                ? `${degF(minute.air.minC)}–${degF(minute.air.maxC)}°F over the race`
                : weather?.humidityPct != null
                  ? `${Math.round(weather.humidityPct)}% humidity`
                  : rw
                    ? 'hourly model average'
                    : 'race-hour reading'
            }
          />
        ) : null}
        {windMph !== null ? (
          <DayTile
            label="Wind"
            value={minute ? formatWind(windMph, windCardinal(rw?.windFromDeg ?? null)) : formatWind(windMph, null)}
            note={
              windMph <= 0
                ? 'still air'
                : minute
                  ? `${mphOf(minute.wind.minKph)}–${mphOf(minute.wind.maxKph)} mph${gustMph !== null && gustMph > windMph + 4 ? `, gusts to ${gustMph}` : ''}`
                  : gustMph !== null && gustMph > windMph + 4
                    ? `gusts to ${gustMph}`
                    : 'steady all race'
            }
          />
        ) : null}
        {rw ? (
          // a report or the stations that call the race dry outrank the model's trace of rain: the sky, not a rain total
          rainMm !== null && rainMm > 0 && (!call || call.rainMayFall) ? (
            <DayTile label={minute ? 'Rain over the race' : 'Rain over the race, modeled'} value={`${formatNumber(rainMm)} mm`} note={call ? `${call.words} (${call.tierWords})` : sky} />
          ) : sky ? (
            <DayTile label="Sky" value={sky} note={call ? `${call.words} (${call.tierWords})` : 'over the race'} />
          ) : null
        ) : rainMm !== null && rainMm > 0 ? (
          <DayTile label="Rain in the race hour" value={`${formatNumber(rainMm)} mm`} note={sky ?? 'race-hour reading'} />
        ) : sky ? (
          <DayTile label="Sky" value={sky} note="during the race hour" />
        ) : null}
      </div>
      {minute ? (
        <div className="minute-wx" data-minute-weather>
          <MinuteEnd label="Green flag" snap={minute.start} timezone={minute.timezone} />
          <MinuteEnd label="Checkered" snap={minute.end} timezone={minute.timezone} />
          <MinuteStrip file={minuteFile} minute={minute} />
          <p className="minute-wx__src">{minuteSources(minute)}</p>
        </div>
      ) : null}
      {venue && venue.visits.length >= 2 && visit && (!rw || (visit.deltaVsPrior?.priorSessionId && raceWeather[visit.deltaVsPrior.priorSessionId])) ? (
        <YoYConditionsStrip
          venue={venue}
          visit={visit}
          shown={{ tempF, humidityPct: weather?.humidityPct ?? null, windMph }}
          raceWindow={
            rw && visit.deltaVsPrior?.priorSessionId && raceWeather[visit.deltaVsPrior.priorSessionId]
              ? { here: rw, prior: raceWeather[visit.deltaVsPrior.priorSessionId] }
              : null
          }
        />
      ) : null}
    </Card>
  );
};

/* ---------- where the lap time lived (humanized section strengths) ---------- */

const SectionRow = ({ name, percentile }: { name: string; percentile: number }) => {
  const pct = Math.round(percentile * 100);
  return (
    <div className="row" style={{ gap: 10, alignItems: 'center' }}>
      <span
        title={name}
        style={{ fontSize: 12.5, color: 'var(--ink-secondary)', flex: '0 0 47%', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {name}
      </span>
      <span style={{ position: 'relative', flex: 1, height: 4, borderRadius: 2, background: 'var(--surface-2)' }}>
        <span
          style={{
            position: 'absolute',
            top: -3,
            left: `calc(${pct}% - 5px)`,
            width: 10,
            height: 10,
            borderRadius: '50%',
            background: 'var(--ink-primary)'
          }}
        />
      </span>
      <span className="tnum" style={{ fontSize: 12, color: 'var(--ink-primary)', width: 38, textAlign: 'right' }}>
        {ordinal(pct)}
      </span>
    </div>
  );
};

const SectionStory = ({ story }: { story: RaceStoryPack }) => {
  const sections = story.sections;
  if (!sections || (sections.comparisonRows ?? 0) < 50) return null; // display policy: suppress low denominators
  if (sections.best.length === 0 && sections.weakest.length === 0) return null;
  return (
    <Card
      className="card--flex"
      title="Where the lap time lived"
      action={
        <SourcePill
          title="Section signal"
          entries={[
            {
              label: 'Official Section Results reports',
              path: 'analysis/indy-nxt-discovery/output/deep_dive/tables/section_results_deep_by_race.csv',
              note: `Percentile of Bryce's section times vs the field across ${formatNumber(sections.comparisonRows, 0)} comparisons. Names follow the track's official timing stations.`
            }
          ]}
          caveats={[sections.caveat]}
        />
      }
    >
      {/* Intro line shares a baseline with the team card's intro (Jack's review). */}
      <p style={{ margin: '0 0 12px', fontSize: 13.5, color: 'var(--ink-secondary)', minHeight: 20 }}>
        Section-by-section pace against the whole field.
      </p>
      <div className="grid grid--2" style={{ gap: 22 }}>
        <div>
          <span className="caption">Strongest stretches</span>
          <div className="stack" style={{ gap: 10, marginTop: 10 }}>
            {sections.best.slice(0, 4).map((section) => (
              <SectionRow key={section.name} name={section.name} percentile={section.percentile} />
            ))}
          </div>
        </div>
        <div>
          <span className="caption">Toughest stretches</span>
          <div className="stack" style={{ gap: 10, marginTop: 10 }}>
            {sections.weakest.slice(0, 4).map((section) => (
              <SectionRow key={section.name} name={section.name} percentile={section.percentile} />
            ))}
          </div>
        </div>
      </div>
      <p style={{ margin: 0, paddingTop: 14, marginTop: 'auto', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Percentile of the field beaten in each timing section, from {formatNumber(sections.comparisonRows, 0)} official comparisons
        across the weekend.
      </p>
    </Card>
  );
};

/* ---------- the restart report card: green-lap moves against the field ---------- */

const restartCountWord = (value: number): string =>
  ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'][value] ?? String(value);

const RestartDeltaChip = ({ net }: { net: number }) => {
  const gain = formatGain(net);
  if (!gain) return null;
  return (
    <span className={`stat__delta stat__delta--${gain.direction}`} style={{ fontSize: 13 }}>
      {gain.direction === 'flat' ? 'held' : gain.text}
    </span>
  );
};

const restartSourcePill = (
  <SourcePill
    title="Restarts, green-lap by green-lap"
    entries={[
      {
        label: 'Official caution summary',
        path: 'data/career/career.dataset.json',
        note: 'Each restart is the first green lap after an official caution period, from the Results-PDF caution summary.'
      },
      {
        label: 'Official lap chart',
        path: 'analysis/restart-report/output/tables/restart_events.csv',
        note: 'Running order at the last caution lap vs two green laps later, for every car. Positions only, never lap times.'
      }
    ]}
    caveats={[
      'Positions can shift for pit cycles as well as passes; this is net movement, not a pass count.',
      'A window shorter than two laps means a fresh caution or the finish arrived first.'
    ]}
  />
);

/** The quiet field-baseline line (Brief K v2): the typical restart place-swing
 *  across the whole field at this venue — the norm Bryce's figures read against.
 *  Falls back to the series-wide baseline when the venue's sample is thin, and
 *  always states its denominator. Venue resolved from the validated restart
 *  report by this race's session id. */
const RestartBaselineLine = ({ sessionId }: { sessionId: string }) => {
  const report = uiDataPackage.screens.careerLab.restarts;
  const field = report.fieldBaseline;
  if (!field) return null;
  const venueSlug = (report.byRace ?? []).find((row) => row.sessionId === sessionId)?.venueSlug ?? null;
  const venueRow = venueSlug ? (report.venueBaselines ?? []).find((row) => row.venueSlug === venueSlug) ?? null : null;
  const stableVenue = venueRow && venueRow.stable ? venueRow : null;
  const sentence = restartBaselineSentence(stableVenue ?? field, stableVenue ? 'venue' : 'series');
  if (!sentence) return null;
  const thin =
    !stableVenue && venueRow && venueRow.restarts > 0
      ? restartThinVenueNote(shortVenue(venueRow.trackName), venueRow.restarts)
      : null;
  return (
    <p style={{ margin: '12px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
      {sentence}
      {thin ? ` · ${thin}` : ''}
    </p>
  );
};

const RestartsCard = ({ story }: { story: RaceStoryPack }) => {
  const restarts = story.restarts;
  if (!restarts) return null;

  // Honest empty states: no cautions, or the only caution ran to the flag.
  if (restarts.detected === 0) {
    const line =
      restarts.noRestartReason === 'cautions_ended_under_yellow'
        ? 'The caution flew as the race wound down, so there was no restart to run.'
        : 'The field ran green flag to flag: no cautions, so no restarts this race.';
    return (
      <Card title={<><Flag size={15} aria-hidden />Restarts</>} action={restartSourcePill}>
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>{line}</p>
      </Card>
    );
  }

  const classified = restarts.events.filter((event) => event.bryce);
  const detectedWord = restartCountWord(restarts.detected);

  // Bryce's race ended before (or without covering) the restarts: keep the field
  // fact, give the day dignity, and show no read we cannot stand behind.
  if (classified.length === 0) {
    return (
      <Card title={<><Flag size={15} aria-hidden />Restarts</>} action={restartSourcePill}>
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
          The field took {detectedWord} restart{restarts.detected === 1 ? '' : 's'} this race; Bryce's lap-chart line doesn't
          reach them, so there's no restart read to show for him here.
        </p>
        <RestartBaselineLine sessionId={story.sessionId} />
      </Card>
    );
  }

  const { bryce } = restarts;
  const countedWord = restartCountWord(bryce.counted);
  const heldOrGained = bryce.gained + bryce.held;

  // Headline: superlatives are computed, never asserted; wording stays Bryce-first
  // and never leans on deficit language on a tougher restart day.
  let headline: string;
  if (bryce.soleBestInField) {
    headline = `No car in the field made up more ground on the restarts than Bryce.`;
  } else if (bryce.net > 0) {
    headline = `Bryce gained ${bryce.net} spot${bryce.net === 1 ? '' : 's'} across ${countedWord} restart${bryce.counted === 1 ? '' : 's'}.`;
  } else if (heldOrGained === bryce.counted) {
    headline =
      bryce.counted === 1
        ? 'Bryce held or gained his spot on the one restart.'
        : `Bryce held or gained his spot on all ${countedWord} restarts.`;
  } else if (bryce.gained > 0) {
    headline = `Bryce moved forward on ${restartCountWord(bryce.gained)} of ${countedWord} restart${bryce.counted === 1 ? '' : 's'}.`;
  } else if (bryce.held > 0) {
    headline = `Bryce held station on ${restartCountWord(bryce.held)} of ${countedWord} restart${bryce.counted === 1 ? '' : 's'}.`;
  } else {
    headline = `Bryce took the green on ${countedWord} restart${bryce.counted === 1 ? '' : 's'} this race.`;
  }

  // The per-restart rows below always carry each honest rank; the summary rank
  // is elevated to a headline only when it reads as a highlight — a deficit is
  // never headlined (house dignity rule).
  const showRankLine = bryce.soleBestInField || bryce.net >= 0;
  const rankLine =
    showRankLine && bryce.rankInField !== null && bryce.fieldSizeRanked
      ? bryce.soleBestInField
        ? `Best of ${bryce.fieldSizeRanked} cars on the restarts.`
        : `${ordinal(bryce.rankInField)} of ${bryce.fieldSizeRanked} cars for ground made up on the restarts.`
      : null;

  return (
    <Card title={<><Flag size={15} aria-hidden />Restarts</>} action={restartSourcePill}>
      <p style={{ margin: '0 0 4px', fontSize: 15, color: 'var(--ink-primary)', fontWeight: 560 }}>{headline}</p>
      {rankLine ? (
        <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--ink-secondary)' }}>{rankLine}</p>
      ) : (
        <div style={{ height: 12 }} />
      )}

      <div className="stack" style={{ gap: 0 }}>
        {classified.map((event, index) => {
          const before = event.bryce!.baselinePosition;
          const after = event.bryce!.endPosition;
          const rank = event.bryce!.rankInField;
          const size = event.bryce!.fieldSize;
          return (
            <div
              key={event.restartIndex ?? index}
              className="row"
              title={event.cautionReasons ? `Restart after: ${event.cautionReasons}` : undefined}
              style={{
                gap: 12,
                alignItems: 'center',
                padding: '11px 0',
                borderTop: index === 0 ? 'none' : '1px solid rgba(0,0,0,0.06)'
              }}
            >
              <span className="caption" style={{ flex: '0 0 76px' }}>
                Lap {event.restartLap}
                {!event.fullWindow ? ' ·' : ''}
              </span>
              <span className="tnum" style={{ flex: 1, fontSize: 14, color: 'var(--ink-primary)' }}>
                {formatPosition(before)} <span style={{ color: 'var(--ink-muted)' }}>→</span> {formatPosition(after)}
              </span>
              <RestartDeltaChip net={event.bryce!.net ?? 0} />
              {rank !== null && size ? (
                <span className="tnum" style={{ flex: '0 0 84px', textAlign: 'right', fontSize: 12, color: 'var(--ink-secondary)' }}>
                  {ordinal(rank)} of {size}
                </span>
              ) : (
                <span style={{ flex: '0 0 84px' }} />
              )}
            </div>
          );
        })}
      </div>

      <RestartBaselineLine sessionId={story.sessionId} />

      <p style={{ margin: '14px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Running order over the two green laps after each restart, Bryce against the full field
        {classified.length < restarts.detected
          ? ` · ${restartCountWord(restarts.detected - classified.length)} later restart${restarts.detected - classified.length === 1 ? '' : 's'} ran after his race`
          : ''}
        . Positions, not lap times.
      </p>
    </Card>
  );
};

/* ---------- inside the team (number-line, same form as the points strip) ---------- */

const TeamStrip = ({ story }: { story: RaceStoryPack }) => {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>();
  const [tip, setTip] = useState<ChartTip | null>(null);
  const tap = useTapPreview();
  const teammates = story.teammates;
  const fieldSize = Math.max(story.lapChart.fieldSize, ...teammates.map((teammate) => teammate.finishPosition ?? 1));
  const height = 66;
  const axisY = 36;
  const x = (position: number) => 14 + ((position - 1) / Math.max(fieldSize - 1, 1)) * (width - 28);

  if (teammates.length < 2) return null;
  return (
    <div ref={ref} style={{ width: '100%', position: 'relative' }}>
      {width > 0 ? (
        <svg width={width} height={height} role="img" aria-label="Team finishing positions">
          <line x1={14} x2={width - 14} y1={axisY} y2={axisY} stroke="var(--grid-hairline)" strokeWidth={1.5} />
          {[1, Math.round(fieldSize / 2), fieldSize].map((tick) => (
            <text
              key={tick}
              x={x(tick)}
              y={axisY + 22}
              textAnchor="middle"
              fill="var(--ink-muted)"
              fontFamily={chartFont}
              fontSize={12}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              P{tick}
            </text>
          ))}
          {teammates.map((teammate) => {
            const finish = teammate.finishPosition;
            if (finish === null) return null;
            const pointX = x(finish);
            const detailParts = [
              teammate.carNumber ? `car ${teammate.carNumber}` : null,
              teammate.startPosition !== null ? `P${teammate.startPosition} → P${finish}` : `finished P${finish}`,
              teammate.status && teammate.status !== 'running' ? teammate.status : null
            ].filter(Boolean);
            return (
              <g key={teammate.driverName}>
                {teammate.isBryce ? (
                  <rect x={pointX - 10} y={axisY - 10} width={20} height={20} rx={5} fill="var(--bryce)" />
                ) : (
                  <circle cx={pointX} cy={axisY} r={4} fill="var(--ink-primary)" fillOpacity={0.55} />
                )}
                {teammate.isBryce ? (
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
                ) : null}
                <circle
                  cx={pointX}
                  cy={axisY}
                  r={12}
                  fill="transparent"
                  {...tap.target(teammate.driverName, {
                    show: () => setTip({ x: pointX, y: axisY - 8, under: axisY + 12, title: teammate.driverName, detail: detailParts.join(' · ') }),
                    hide: () => setTip(null)
                  })}
                />
              </g>
            );
          })}
        </svg>
      ) : null}
      {tip ? <ChartTipCard tip={tip} width={width} tap={tap} /> : null}
    </div>
  );
};

const TeamStory = ({ story }: { story: RaceStoryPack }) => {
  const teammates = story.teammates;
  if (teammates.length < 2) return null;
  const bryceRow = teammates.find((teammate) => teammate.isBryce);
  const bryceTeamRank = bryceRow ? teammates.filter((teammate) => (teammate.finishPosition ?? 99) < (bryceRow.finishPosition ?? 99)).length + 1 : null;
  return (
    <Card
      className="card--flex"
      title={
        <>
          <Users size={15} aria-hidden />
          Inside {story.teamContext?.teamName ?? 'the team'}
        </>
      }
      action={
        <SourcePill
          title="Team context"
          entries={[
            {
              label: 'Official results · same session',
              path: 'analysis/indy-nxt-discovery/output/deep_dive/tables/team_context_by_race.csv',
              note: 'Finishing positions for every car the team ran in this race.'
            }
          ]}
          caveats={story.teamContext?.statusCaveat ? [story.teamContext.statusCaveat] : undefined}
        />
      }
    >
      <p style={{ margin: '0 0 12px', fontSize: 13.5, color: 'var(--ink-secondary)', minHeight: 20 }}>
        {bryceTeamRank !== null ? (
          <>
            <strong style={{ color: 'var(--ink-primary)' }}>{ordinal(bryceTeamRank)}</strong> of {teammates.length}{' '}
            {story.teamContext?.teamName ?? 'team'} cars
            {story.teamContext?.teamAverageFinish !== null ? ` · team average finish ${formatNumber(story.teamContext?.teamAverageFinish)}` : ''}
          </>
        ) : null}
      </p>
      <TeamStrip story={story} />
      <div className="stack" style={{ gap: 0, marginTop: 4 }}>
        {teammates
          .filter((teammate) => !teammate.isBryce)
          .map((teammate) => (
            <div
              key={teammate.driverName}
              className="row row--between"
              style={{ padding: '6px 0', borderBottom: '1px solid var(--grid-hairline)', fontSize: 13 }}
            >
              <span style={{ fontWeight: 520 }}>{teammate.driverName}</span>
              <span className="tnum" style={{ color: 'var(--ink-secondary)' }}>
                {teammate.startPosition !== null ? `P${teammate.startPosition} → ` : ''}
                {formatPosition(teammate.finishPosition)}
                {teammate.status && teammate.status !== 'running' ? ` · ${teammate.status}` : ''}
              </span>
            </div>
          ))}
      </div>
      <p style={{ margin: 0, paddingTop: 14, marginTop: 'auto', fontSize: 12.5, color: 'var(--ink-muted)' }}>
        Every {story.teamContext?.teamName ?? 'team'} car in this race, start to finish, from official results.
      </p>
    </Card>
  );
};

/* ---------- weekend arc ---------- */

/** The hero's qualifying line, with both denominators said: "Qualified 10th of
 *  24, 5th of 12 in his qualifying group." The race-story pack's weekend signal
 *  carries only the bare group rank (the old "Qualifying session P5" under
 *  "from P10" read as a contradiction), so the line comes from the official
 *  qualifying classification the qualifying module already resolves for this
 *  race. When the grid he started from differs from where he qualified, both
 *  are stated and nothing is guessed about why. No classification, no line. */
const qualifyingLine = (resolution: ReturnType<typeof useQualiLabForRace>, start: number | null): string | null => {
  if (!resolution || resolution === 'failed') return null;
  const session = resolution.session;
  if (session?.qualifyingStatus === 'cancelled') return null;
  const grid = resolution.gridClassification;
  const position = grid?.combinedGridPosition ?? session?.combinedGridPosition ?? null;
  const size = grid?.combinedFieldSize ?? session?.combinedFieldSize ?? null;
  if (position === null || size === null) return null;
  const groupRank = grid ? grid.groupRank ?? null : session?.onTrackGroupRank ?? null;
  const groupSize = grid ? grid.groupFieldSize ?? null : session?.groupFieldSize ?? null;
  const group =
    groupRank !== null && groupSize !== null && !(groupRank === position && groupSize === size)
      ? `, ${ordinal(groupRank)} of ${groupSize} in his ${session?.isOval ? 'session' : 'qualifying group'}`
      : '';
  const moved = start !== null && start !== position ? `. Started P${start}` : '';
  return `Qualified ${ordinal(position)} of ${size}${group}${moved}.`;
};

/** Practice is the one weekend station the qualifying line doesn't cover. */
const practiceLine = (story: RaceStoryPack): string | null =>
  story.weekendSignal?.bestPracticeRank != null ? `Best in practice: P${story.weekendSignal.bestPracticeRank}.` : null;

/* ---------- hero verdict (field-strength framing, facts + context only) ---------- */

const verdictFor = (story: RaceStoryPack): string | null => {
  const strength = story.fieldStrength;
  if (!strength || strength.resultVsFieldStrength === null) return null;
  const delta = strength.resultVsFieldStrength;
  if (delta > 0.05) return 'Finished ahead of what this field’s strength suggested.';
  if (delta >= -0.05) return 'Right in line with what this field’s strength suggested.';
  const depth = strength.seasonDepthRank;
  if (depth && depth.rank <= 3) {
    return `One of the season’s deepest fields: ${ordinal(depth.rank)} of ${depth.of} by rating.`;
  }
  return null;
};

/* ---------- screen ---------- */

/* ---------- the time machine: watch this race unfold ---------- */

/** Silent unless our own/lake capture of THIS race exists, or the venue has a
 *  watchable capture from an EARLIER year. Where the magic is real, it invites
 *  you into the Live page in replay mode: this race's own replay first, then a
 *  quiet "watch an earlier year here" for each prior visit-year at this venue.
 *  Prior years join STRICTLY by venue identity — the venue-dossier visits for
 *  this race's venue, each resolved through watchableCaptureForRace — never by
 *  event name, which drifts year to year. */
const WatchRaceUnfold = ({ sessionId }: { sessionId: string }) => {
  const available = useReplayCatalog();
  const venue = getVenueBySessionId(sessionId);
  const currentVisit = venue?.visits.find((visit) => visit.sessionId === sessionId) ?? null;
  const currentCapture = available ? watchableCaptureForRace(available, sessionId) : null;
  const priors = priorYearReplaysAtVenue(available, pastVisits(venue, sessionId), currentVisit?.seasonYear);

  if (!currentCapture && priors.length === 0) return null;

  /* Round 6 (Jack, Nov 16: "too much text" up top): the replays sit in the
   * result block as links, not a band of their own. The method sentence and
   * the per-row capture names fold into one line that names each capture once
   * (a third-party capture is still named where its replay is offered), with
   * the details one click away in its source drawer. */
  const currentTier = currentCapture ? replayProvenance(currentCapture) : null;
  /* The tier names read as a sentence here; the drawer keeps the full labels. */
  const tierWords = (tier: ReplayProvenance) =>
    isBryceCastCaptureTier(tier.tier)
      ? 'our Race Control capture'
      : tier.tier === 'racetools_capture'
        ? 'the RaceTools race-weekend capture'
        : tier.tier === 'timing71_normalized'
          ? 'third-party timing (Timing71)'
          : `the ${tier.label}`;
  const priorWordsList = [...new Set(priors.map((prior) => tierWords(replayProvenance(prior.capture))))];
  const provenanceLine = (() => {
    const priorWords = priorWordsList.join(' and ');
    if (currentTier && priors.length === 0) return `Replayed from ${tierWords(currentTier)}.`;
    if (!currentTier) return `Replayed from ${priorWords}.`;
    if (priorWordsList.length === 1 && priorWordsList[0] === tierWords(currentTier)) return `Replayed from ${tierWords(currentTier)}.`;
    return `This race from ${tierWords(currentTier)}; earlier years from ${priorWords}.`;
  })();
  const provenanceEntries: SourceEntry[] = [
    ...(currentCapture && currentTier
      ? [{ label: `This race · ${currentTier.label}`, note: currentTier.detail }]
      : []),
    ...priors.map((prior) => {
      const prov = replayProvenance(prior.capture);
      return { label: `${prior.raceLabel} · ${prov.label}`, note: prov.detail };
    })
  ];
  const provenanceCaveats = [
    ...new Set(
      [currentTier?.caveat ?? null, ...priors.map((prior) => replayProvenance(prior.capture).caveat)].filter(
        (caveat): caveat is string => Boolean(caveat)
      )
    ),
    'Replays show timing as it was recorded, second by second. Sampling intervals vary and the archive can contain gaps.'
  ];

  return (
    <section className="race-watch" aria-label="Watch this race unfold">
      {currentCapture ? (
        <ReplayAffordance capture={currentCapture} fromSessionId={sessionId} title="Watch this race unfold" />
      ) : null}
      {priors.length > 0 ? (
        <div className={`race-watch__years${currentCapture ? '' : ' race-watch__years--sole'}`}>
          <span className="race-watch__lead">{currentCapture ? 'Earlier years here' : 'Watch an earlier year here'}</span>
          <div className="race-watch__list">
            {priors.map((prior) => (
              <ReplayAffordance
                key={prior.sessionId}
                capture={prior.capture}
                fromSessionId={prior.sessionId}
                title={currentCapture ? prior.raceLabel : priorYearTitle(prior.seasonYear, prior.raceLabel)}
                variant="compact"
              />
            ))}
          </div>
        </div>
      ) : null}
      <p className="race-watch__prov">
        {provenanceLine} <SourcePill title="The replays" entries={provenanceEntries} caveats={provenanceCaveats} />
      </p>
    </section>
  );
};

/* ---------- the header's track: the 3D model, shaded by his pace this race ---------- */

/** The colour key over the header model: the house ink-to-gold ramp, with the
 *  one line that says what a shade means here. */
const HeroHeatKey = ({ basis }: { basis: 'field_times' | 'lap_rank' }) => {
  const stops = [0, 0.2, 0.4, 0.5, 0.6, 0.8, 1];
  return (
    <div className="race-hero__key">
      <span className="race-hero__ramp" aria-hidden>
        <span>Tougher</span>
        <span className="race-hero__swatches">
          {stops.map((stop) => (
            <span key={stop} style={{ background: inkGoldDiverging(stop) }} />
          ))}
        </span>
        <span>Stronger</span>
      </span>
      <span className="race-hero__key-words">
        {basis === 'field_times'
          ? 'Each section shaded by his time against the other cars over the whole race'
          : 'Each section shaded by where he ranked in the field, lap by lap, over the whole race'}
      </span>
    </div>
  );
};

/**
 * The race page's header map (round 6, Jack's November 16 review: "the header
 * still has the old 2D map"). The same interactive model and the same data
 * path as /tracks and as this page's section-by-section block: the race's
 * section laps, the whole race, the median lap, shaded on the `field_times`
 * basis (the share of the other cars he beat over the same laps), and in its
 * hover the same words the section block's bars use. The mapping mirrors
 * SectionHeatCard's Tracks layout for its whole-race scope; that block, lower
 * on the page, keeps the scopes (thirds, one lap, qualifying).
 */
const HeroTrackModel = ({
  outline,
  anchors,
  laps,
  fallbackSet
}: {
  outline: TrackOutline;
  anchors: TrackSectionAnchorSet | null;
  laps: SectionLapsPack | null;
  fallbackSet: SectionObservationSet | null;
}) => {
  const set = useMemo(() => (laps ? sectionObservationsFromLaps(laps) : fallbackSet), [laps, fallbackSet]);
  const heat = useMemo(
    () => (anchors && set ? resolveHeatSections(anchors, set, { basis: 'field_times' }) : []),
    [anchors, set]
  );
  const budget = useMemo(() => (laps && anchors ? lapBudgetOf(laps, anchors, outline) : null), [laps, anchors, outline]);
  const hasHeat = heat.length > 0;
  const basis: 'field_times' | 'lap_rank' = heat.some((section) => section.fieldCars !== null) ? 'field_times' : 'lap_rank';

  const sections = useMemo((): TrackModelSection[] => {
    if (!anchors || !hasHeat) return [];
    const heatByName = new Map(heat.map((section) => [section.sectionName, section]));
    const rowByName = new Map((budget?.rows ?? []).map((row) => [row.sectionName, row]));
    const where = 'this race';
    return sectionsInLapOrder(anchors, outline).map((anchor) => {
      const section = heatByName.get(anchor.sectionName) ?? null;
      const row = rowByName.get(anchor.sectionName) ?? null;
      const derived = (anchor.kind ?? 'measured') === 'derived_remainder';
      const share = section
        ? section.fieldBeaten !== null && section.fieldCars !== null
          ? `quicker than ${section.fieldBeaten} of the ${section.fieldCars} other cars ${where}`
          : `beat ${Math.round(section.percentile * 100)}% of the field ${where}`
        : null;
      const seconds = row && budget ? (row.state === 'compared' ? againstFieldWords(row.delta!) : budgetMissingCopy(row, budget)) : null;
      const fewLaps = !section ? `not compared, fewer than ${MIN_CLEAN_LAPS} clean laps ${where}` : null;
      const words = section
        ? row?.state === 'compared'
          ? seconds!
          : share!
        : seconds && row?.state !== 'too_few'
          ? seconds
          : fewLaps ?? 'not compared';
      const detail = section
        ? row?.state === 'compared'
          ? share
          : seconds
            ? `seconds ${seconds}`
            : null
        : derived
          ? 'derived from lap time minus the timed sections'
          : null;
      return {
        key: anchor.sectionName,
        label: derived ? 'The rest of the lap, together' : anchor.label,
        spans: [
          [anchor.startT, anchor.endT] as [number, number],
          ...(anchor.additionalSpans ?? []).map((span) => [span.startT, span.endT] as [number, number])
        ],
        color: section ? inkGoldDiverging(section.percentile) : null,
        dashed: derived,
        words,
        detail: section && derived ? `${detail ?? ''}${detail ? '; ' : ''}derived from lap time` : detail
      };
    });
  }, [anchors, hasHeat, heat, budget, outline]);

  /* Where the shades come from, named where they are drawn: the RaceTools
   * capture's timing loops (a third party, never "official timing") or the
   * official Section Results. */
  const measured = set?.sourceTier === 'lake_loop_crossings';
  const sourceEntries: SourceEntry[] = !hasHeat || !anchors
    ? []
    : measured
      ? [
          {
            label: 'RaceTools race-weekend capture · timing-loop crossings',
            path: laps?.sourceRefs?.find((ref) => ref.key === 'nashvilleIntervalPack')?.path ?? 'analysis/semantic-layer/output/nashville/',
            note: `His section times and the field's, differenced from the RaceTools race-weekend capture's timing-loop crossings: ${measuredSectionCount(anchors)} sections tiling the lap. A third-party capture, not official timing.`
          }
        ]
      : [
          {
            label: 'Official Section Results, lap by lap',
            path: 'analysis/indy-nxt-race-lap-section-enhancement/output/race_section_lap_observations.csv',
            note: "His section times and the field's from the official timing loops, whole race, clean green-flag laps only."
          }
        ];
  const sourceCaveats = [
    measured
      ? 'Section times come from timing-loop crossings: time-based, not GPS or car position, and not official timing.'
      : 'Section times come from official timing loops. They are time-based, not GPS or car position.',
    ...(set ? [set.caveat] : []),
    ...(anchors ? [anchors.note] : [])
  ].filter(Boolean);

  const anyPale = sections.some((section) => section.color === null);
  const derivedKey = anchors ? hasDerivedRemainder(anchors) : false;
  const legend = hasHeat ? (
    <>
      <HeroHeatKey basis={basis} />
      {anyPale || derivedKey ? (
        <div className="track3d-key">
          {anyPale ? (
            <span className="track3d-key__item">
              <span className="track3d-key__pale" aria-hidden /> pale: not compared
            </span>
          ) : null}
          {derivedKey ? (
            <span className="track3d-key__item">
              <span className="track3d-key__dash" aria-hidden /> dashed: derived from lap time
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  ) : null;

  const unshadedWhy = !anchors
    ? null
    : !set
      ? 'Not shaded: no section times are on file for this race.'
      : 'Not shaded: no section comparison for this race.';
  const caption = (
    <>
      {hasHeat ? (measured ? 'Section times from the RaceTools race-weekend capture.' : 'Section times from official timing loops.') : unshadedWhy}
      {sourceEntries.length > 0 ? (
        <>
          {' '}
          <SourcePill title="The track, shaded by his pace" entries={sourceEntries} caveats={sourceCaveats} />
          <span aria-hidden> ·</span>
        </>
      ) : null}
    </>
  );

  return (
    <TrackModelSlot
      slug={outline.slug}
      name={outline.name}
      sections={sections}
      legend={legend}
      caption={caption}
      fallback={
        <div className="race-hero__flat">
          {legend}
          <TrackArt
            outline={outline}
            showCornerLabels={false}
            maxHeight={440}
            strokeScale={1.6}
            sections={hasHeat ? { resolved: heat, showLabels: false } : null}
          />
        </div>
      }
    />
  );
};

export const RaceDetailScreen = ({ sessionId }: { sessionId: string }) => {
  const [entry, setEntry] = useState<ArchiveEntry | null | 'loading'>('loading');
  const [story, setStory] = useState<RaceStoryPack | null>(null);
  const [sectionLaps, setSectionLaps] = useState<SectionLapsPack | null>(null);
  const [visitPacks, setVisitPacks] = useState<SectionLapsPack[]>([]);
  const [passMarks, setPassMarks] = useState<PassMarksPack | null>(null);

  useEffect(() => {
    setEntry('loading');
    setStory(null);
    setSectionLaps(null);
    setVisitPacks([]);
    setPassMarks(null);
    loadPassMarks(sessionId)
      .then((pack) => setPassMarks(pack))
      .catch(() => setPassMarks(null));
    loadDebriefBySessionId(sessionId)
      .then((found) => setEntry(found))
      .catch(() => setEntry(null));
    loadRaceStory(sessionId)
      .then((pack) => setStory(pack))
      .catch(() => setStory(null));
    loadSectionLaps(sessionId)
      .then(async (pack) => {
        setSectionLaps(pack);
        if (!pack) return;
        const visitRefs = sectionLapVisitsFor(pack.venueName);
        if (visitRefs.length < 2) return;
        const loaded = await Promise.all(visitRefs.map((ref) => loadSectionLaps(ref.sessionId).catch(() => null)));
        setVisitPacks(loaded.filter((visit): visit is SectionLapsPack => visit !== null));
      })
      .catch(() => setSectionLaps(null));
  }, [sessionId]);

  /* The footer source line must name the feeds the visible replay cards cite, so
   * the catalog is read here — before any early return — and threaded down. */
  const replayCatalog = useReplayCatalog();

  /* The qualifying resolution is hoisted here (not read inside the card) so the
   * footer provenance can include the Quali module's own source tier when it
   * renders. Read before any early return. */
  const qualiResolution = useQualiLabForRace(sessionId);

  if (entry === 'loading') {
    return (
      <div className="page stack">
        <div className="skeleton" style={{ height: 40 }} />
        <div className="skeleton" style={{ height: 220 }} />
        <div className="skeleton" style={{ height: 340 }} />
      </div>
    );
  }

  if (!entry) {
    return (
      <div className="page stack">
        <Link to="/races" className="navlink" style={{ alignSelf: 'flex-start' }}>
          <ArrowLeft size={14} aria-hidden /> All races
        </Link>
        <Card>
          <Unavailable>No debrief pack exists for this session yet.</Unavailable>
        </Card>
      </div>
    );
  }

  const { pack } = entry;
  const finish = asNumber(pack.outcome.finishPosition);
  const start = asNumber(pack.outcome.startPosition);
  const gain = start !== null && finish !== null ? formatGain(start - finish) : null;
  const dossierVenue = getVenueBySessionId(sessionId);
  const dossierVisit = dossierVenue?.visits.find((visit) => visit.sessionId === sessionId) ?? null;
  /* Two counts, two meanings. The official results list every car in the race
   * (24 at Monterey Race 2, which is also the "10th of 24" grid). The lap chart
   * draws only cars that completed a lap (22 there: two went out on lap 1). The
   * hero states the results field; the lap chart names the difference. */
  const resultsFieldSize = dossierVisit?.result.fieldSize ?? null;
  const fieldSize = resultsFieldSize ?? story?.lapChart.fieldSize ?? asNumber(pack.lapStory?.fieldLapDrivers);
  /* The race's own date when the pack carries it (raceOrder.sessionStartDate);
   * eventStartDate is the WEEKEND's first day and can sit a day early. */
  const eventDate =
    asString((pack.raceOrder as Row | undefined)?.sessionStartDate) ??
    asString((pack as unknown as Row).eventStartDate);
  const verdict = story ? verdictFor(story) : null;
  const qualified = qualifyingLine(qualiResolution, start);
  const practice = story ? practiceLine(story) : null;
  const moverName = asString(pack.lapStory?.topLapChartMover);
  const moverGain = asNumber(pack.lapStory?.topLapChartGain);
  const mover = moverName && moverGain !== null ? { name: moverName, gain: moverGain } : null;
  const impact = story?.pointsImpact ?? null;
  const standingMove =
    impact && impact.standingBefore !== null && impact.standingAfter !== null && impact.standingBefore !== impact.standingAfter
      ? impact.standingAfter < impact.standingBefore
        ? { text: `up from P${impact.standingBefore}`, direction: 'up' as const }
        : { text: `from P${impact.standingBefore}`, direction: 'down' as const }
      : null;
  const bryceStatus = story?.bryce.status ?? null;
  const outline = trackOutlineFor(asString(pack.track.name));
  /* Anchored venues only: any curation still held at 'approximate' (a venue
   * whose span placement isn't yet visually verified) renders no heat layer and
   * keeps SectionStory. WWTR was promoted once its lake-map loop locations were
   * wired; road/street venues without verifiable geometry stay unregistered. */
  const sectionAnchorsAny = trackSectionsFor(asString(pack.track.name));
  const pdfAnchors = sectionAnchorsAny && sectionAnchorsAny.confidence === 'anchored' ? sectionAnchorsAny : null;
  /* When THIS race carries measured loop-crossing data, the heat map upgrades to
   * the venue's finer 8-section tiling (Nashville 2024/2025); every other race
   * keeps the curated-PDF set. Both flow through the identical contract. */
  const measuredAnchors =
    sectionLaps?.sourceTier === 'lake_loop_crossings' ? measuredTrackSectionsFor(asString(pack.track.name)) : null;
  const sectionAnchors = measuredAnchors ?? pdfAnchors;
  const qualifyingHeat = resolveQualifyingHeatMode(qualiResolution, asString(pack.track.name), sectionAnchors);
  const fallbackSet = story ? sectionObservationsFromRaceStory(story) : null;
  const standingAfter = impact?.standingAfter ?? asNumber(pack.outcome.standingRank);
  const resultEntries: SourceEntry[] = pack.sourceRefs.slice(0, 6).map((ref) => ({
    label: asString(ref.kind) ?? asString(ref.table) ?? 'Official source table',
    path: asString(ref.path) ?? undefined
  }));
  const resultCaveats =
    bryceStatus && bryceStatus !== 'running' ? [...pack.caveats, `Official finishing status: ${bryceStatus}.`] : pack.caveats;
  /* Dignity for a hard day (#23): the header leads with the humane sentence;
     the exact clinical status stays in the source drawer. */
  const endedLine =
    bryceStatus && bryceStatus !== 'running'
      ? `${bryceStatus.charAt(0).toUpperCase()}${bryceStatus.slice(1)} ended Bryce’s race on lap ${(story?.bryce.lapsCompleted ?? 0) + 1}.`
      : null;
  const resultLine = [verdict, endedLine, qualified, practice].filter(Boolean).join(' ');

  return (
    <div className="page stack race-page">
      {/* Round 6 (Jack, Nov 16, screenshot 5: "a lot of weird lines, there's
          too much text, the spacing isn't right"): one block, one left edge.
          The back link, the race and its title sit tight together; under them
          the result, the points and the replays on the left, and the track,
          shaded by his pace, as the interactive 3D model on the right. No
          "Result" label, no wind pill, no method sentences up front: those
          are one click away in the source drawers. */}
      <header className="race-head">
        <Link to="/races" className="navlink race-head__back">
          <ArrowLeft size={14} aria-hidden /> All races
        </Link>
        <span className="kicker">
          {pack.seasonYear} season · Round {roundIndexOf(pack)} · {asString(pack.track.name)}
          {eventDate ? ` · ${formatDate(eventDate, { month: 'long', day: 'numeric' })}` : ''}
        </span>
        {/* One race name across the site (careerRaceNames): "Grand Prix of Monterey · Race 2". */}
        <h1 className="screen-head__title">{labelledRaceTitle({ raceLabel: displayRaceLabel(pack), sessionId: pack.sessionId, trackName: asString(pack.track.name) })}</h1>
      </header>

      <section className={`race-hero${outline ? '' : ' race-hero--no-track'}`} aria-label="The result">
        <div className="race-hero__facts">
          <div className="race-hero__result">
            <span className="race-hero__pos">{formatPosition(finish)}</span>
            {gain ? (
              <span className="race-hero__gain">
                <span className={`stat__delta stat__delta--${gain.direction}`}>
                  {gain.direction === 'flat' ? `Held his grid slot, ${formatPosition(start)}` : `${gain.text} from ${formatPosition(start)}`}
                </span>
                {fieldSize !== null ? <span className="race-hero__field">{fieldSize}-car field</span> : null}
              </span>
            ) : null}
          </div>
          <div className="race-hero__points">
            <Stat label="Points scored" value={impact?.racePoints ?? asNumber(pack.outcome.points) ?? '—'} />
            <Stat label="Season points" value={impact?.cumulativePoints ?? asNumber(pack.outcome.cumulativePoints) ?? '—'} />
            <Stat label="Standing after" value={standingAfter !== null ? `P${standingAfter}` : '—'} delta={standingMove ?? undefined} />
          </div>
          <p className="race-hero__line">
            {resultLine}
            {resultLine ? ' ' : null}
            <SourcePill title={pack.raceLabel} entries={resultEntries} caveats={resultCaveats} />
          </p>
        </div>
        <div className="race-hero__watch">
          <WatchRaceUnfold sessionId={sessionId} />
        </div>
        {outline ? (
          <div className="race-hero__model">
            <TrackWeatherProvider sessionId={sessionId}>
            <HeroTrackModel
              outline={outline}
              anchors={sectionAnchors}
              laps={sectionLaps}
              fallbackSet={fallbackSet}
            />
            </TrackWeatherProvider>
          </div>
        ) : null}
      </section>

      {/* The page reads like the race: the result and its replays (above), the
          race lap by lap, where he was quick (the section-by-section block),
          the other years and qualifying, the day, and the engineering detail
          (the timing archive) last. */}
      {story ? <LapChartCard story={story} mover={mover} resultsFieldSize={resultsFieldSize} /> : null}

      {/* Restarts and the team sit beside each other under the lap chart: both
          read the same race from the running order. */}
      {story && (story.restarts || story.teammates.length >= 2) ? (
        <div className="race-pair">
          <RestartsCard story={story} />
          <TeamStory story={story} />
        </div>
      ) : null}


      {/* Where he was quick, drawn large, after the race lap by lap: the order
          in the plan Jack approved on Nov 14 (result, replay, lap by lap, where
          he was quick, the day), which keeps his July 21 ruling that the
          sections follow the lap chart. The header's model is the race at a
          glance (the whole race); this block keeps the same model with its
          scopes (thirds, one lap, qualifying), the bars and the lap grid, so
          the two are a page apart, never back to back. */}
      {outline && sectionAnchors ? (
        /* Drawn large with the Tracks page's own layout (the map, where his lap
           goes, lap by section). The wrapper carries that page's scope class
           so tracks.css applies to this card and nothing else here. */
        <div className="tracks-page race-quick">
        <SectionHeatCard
          layout="tracks"
          key={sessionId}
          outline={outline}
          anchors={sectionAnchors}
          laps={sectionLaps}
          fallbackSet={fallbackSet}
          passMarks={passMarks}
          title="Race and qualifying, section by section"
          qualifying={qualifyingHeat}
          priorComparison={validPriorComparison(visitPacks, sessionId, sectionAnchors)}
        />
        </div>
      ) : (
        /* No geometric anchors yet (IMS awaits a verified calibration between
           the correct 2.44-mi feed geometry and its outline): the same numbers
           render as the table, IN THE SAME SLOT the heat map occupies on
           anchored pages, whatever their form (Jack's page-to-page
           consistency review, 2026-07-21). */
        story ? <SectionStory story={story} /> : null
      )}

      {outline && sectionAnchors ? (
        <div className="race-years">
          <VenueYearsCard outline={outline} anchors={sectionAnchors} visits={visitPacks} shapeMaxHeight={300} />
        </div>
      ) : null}

      {/* Renders the covered module, a quiet Race-2 note, or nothing (Brief M).
          Resolution hoisted above for footer provenance. */}
      <QualifyingRunByRunCard resolution={qualiResolution} />

      {story ? <TheDay story={story} pack={pack} venue={dossierVenue} visit={dossierVisit} /> : null}

      {/* The retained timing frames are engineering detail: last, before the
          page's source line. */}
      <TimingCoverageCard sessionId={sessionId} />

      {/* The footer claim is built from the sources the page's VISIBLE modules
          actually cite (finding #19): official results + lap chart always; section
          reports when PDF sections render; the RaceTools capture when a measured
          page, pass marks, or a RaceTools replay card show; Timing71 when a
          Timing71-normalized replay card shows; our own capture when its replay
          shows. No claim of "all official" over a third-party feed. */}
      {(() => {
        const tierOf = (visit: SectionLapsPack) => visit.sourceTier ?? 'parsed_pdf_aggregate';
        const packs = [...(sectionLaps ? [sectionLaps] : []), ...visitPacks];
        const hasLake = packs.some((visit) => tierOf(visit) === 'lake_loop_crossings');
        /* Pass marks are RaceTools-capture-derived wherever they draw — they
           put the capture in the claim even on official-PDF section pages. */
        const marksDrawn =
          passMarks !== null && sectionAnchors !== null && resolvePassMarks(sectionAnchors, passMarks).length > 0;
        const hasPdfSections =
          packs.some((visit) => tierOf(visit) !== 'lake_loop_crossings') || (!sectionLaps && story?.sections != null);

        /* Replay cards on this page (WatchRaceUnfold: this race + prior years at
           this venue) cite their own feeds — mirror exactly what renders there. */
        const replayVenue = getVenueBySessionId(sessionId);
        const currentVisit = replayVenue?.visits.find((visit) => visit.sessionId === sessionId) ?? null;
        const currentCapture = replayCatalog ? watchableCaptureForRace(replayCatalog, sessionId) : null;
        const priorReplays = replayCatalog
          ? priorYearReplaysAtVenue(replayCatalog, pastVisits(replayVenue, sessionId), currentVisit?.seasonYear)
          : [];
        const replaySessions = [currentCapture, ...priorReplays.map((prior) => prior.capture)].filter(
          (session): session is ReplaySessionInfo => session !== null
        );
        const replayTiers = new Set(replaySessions.map((session) => replayProvenance(session).tier));

        /* The Quali module draws from its own capture tier when it renders; the
           quiet Race-2 note makes no data claim, so only a rendered session
           counts toward the footer. */
        const qualiTier = qualiResolution && qualiResolution !== 'failed' ? qualiResolution.session?.sourceTier ?? null : null;

        const hasRaceTools = hasLake || marksDrawn || replayTiers.has('racetools_capture') || qualiTier === 'racetools_capture';
        const hasTiming71 = replayTiers.has('timing71_normalized') || qualiTier === 'timing71_normalized';
        const hasOwnCapture = [...replayTiers].some(isBryceCastCaptureTier);

        const parts = ['official results', 'the official lap chart'];
        if (hasPdfSections) parts.push('official section reports');
        if (hasOwnCapture) parts.push('our Race Control timing capture');
        if (hasRaceTools) parts.push('the RaceTools race-weekend capture');
        if (hasTiming71) parts.push('Timing71 normalised timing');
        if (story?.weather) parts.push(uiDataPackage.screens.careerLab.raceWeather?.[story.sessionId]?.grain === 'minute' ? 'weather minute by minute (the track’s sensors, the nearest airport, weather radar over the track, and NOAA HRRR where none measured)' : 'modeled weather (the ECMWF IFS model via Open-Meteo, an hourly average)');
        const sources =
          parts.length === 1
            ? parts[0]
            : parts.length === 2
              ? `${parts[0]} and ${parts[1]}`
              : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;

        return (
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
            Everything on this page comes from {sources}.
          </p>
        );
      })()}
    </div>
  );
};
