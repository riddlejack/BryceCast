/* ---------- next season, as INDYCAR has announced it ----------
 * The packaged upcoming-event window (screens.upcomingPrep.events) is the
 * authority once the career dataset holds the season's events; until then the
 * off-season pages show the INDY NXT calendar INDYCAR announced, read from
 * data/schedules/indy-nxt-announced.json (the same file the calendar builder
 * and the session-weather recorder read). A new season is a data change there,
 * not a code change here.
 *
 * The season shown is the latest one in that file with a race still ahead.
 * With none (a season finished, the next not yet announced) the outlook is
 * null and the pages say the calendar is still to come. */

import announced from '../../data/schedules/indy-nxt-announced.json';

export interface SeasonRace {
  /** Race day, ISO date (venue-local). */
  date: string;
  /** 1-based, in date order. */
  round: number;
  /** Venue as INDYCAR names it. */
  venue: string;
  /** "Race 1" / "Race 2" at a doubleheader, else null. */
  label: string | null;
  /** Canonical BryceCast track name: drives the outline, and his record there. */
  trackName: string | null;
}

export interface NextSeasonOutlook {
  seasonYear: number;
  races: SeasonRace[];
  /** Distinct tracks. */
  venues: number;
  checkedOn: string;
  source: { label: string; url: string };
}

interface AnnouncedFile {
  retrievedAt: string;
  sources: { label: string; url: string }[];
  events: {
    seasonYear: number;
    eventName: string;
    eventStartDate: string;
    track: { id: string; name: string };
    sessions: { sessionType?: string; dateLocal?: string }[];
  }[];
}

const localToday = (now: Date): string =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

export const outlookFrom = (file: AnnouncedFile, now = new Date()): NextSeasonOutlook | null => {
  const today = localToday(now);
  const raceDay = (event: AnnouncedFile['events'][number]) =>
    event.sessions.find((session) => session.sessionType === 'R')?.dateLocal ?? event.eventStartDate;
  const years = [...new Set(file.events.map((event) => event.seasonYear))].sort((a, b) => b - a);
  const seasonYear = years.find((year) => file.events.some((event) => event.seasonYear === year && raceDay(event) >= today));
  if (seasonYear === undefined) return null;
  const races = file.events
    .filter((event) => event.seasonYear === seasonYear)
    .map((event) => ({
      date: raceDay(event),
      venue: event.track.name,
      label: /\bRace \d+$/.exec(event.eventName)?.[0] ?? null,
      trackName: event.track.name
    }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((race, index) => ({ ...race, round: index + 1 }));
  const source = file.sources[0];
  return {
    seasonYear,
    races,
    venues: new Set(races.map((race) => race.venue)).size,
    checkedOn: file.retrievedAt,
    source: { label: source.label, url: source.url }
  };
};

export const nextSeasonOutlook: NextSeasonOutlook | null = outlookFrom(announced as AnnouncedFile);
