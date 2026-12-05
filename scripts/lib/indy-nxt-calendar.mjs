/** Compact canonical calendar for runtime consumers. An analytics package's
 * list of upcoming events is a date-filtered view, not a durable schedule.
 *
 * `announced` (data/schedules/indy-nxt-announced.json) adds the events INDYCAR
 * has announced that the career dataset does not hold yet, so a new season's
 * weekends are on the calendar the day the schedule is published. The dataset
 * wins: an announced event whose id the dataset already has is ignored. */
export const announcedCalendarEvents = (announced, knownIds = new Set()) =>
  (announced?.events ?? [])
    .filter((event) => event?.id && !knownIds.has(event.id))
    .map((event) => ({
      id: event.id, eventId: event.id, eventName: event.eventName,
      seasonYear: event.seasonYear, eventStartDate: event.eventStartDate,
      eventEndDate: event.eventEndDate ?? event.eventStartDate,
      track: { id: event.track?.id ?? null, name: event.track?.name ?? null },
      timezone: event.timezone ?? null,
      status: 'announced',
      sourceRefs: (announced.sources ?? []).map((source) => source.id)
    }));

const byDateThenId = (left, right) =>
  String(left.eventStartDate).localeCompare(String(right.eventStartDate)) || String(left.id).localeCompare(String(right.id));

/** Add announced events to an already-built calendar (same rule as the builder). */
export const withAnnouncedEvents = (calendar, announced) => {
  const extra = announcedCalendarEvents(announced, new Set((calendar.events ?? []).filter((event) => event.status !== 'announced').map((event) => event.id))).sort(byDateThenId);
  const own = (calendar.events ?? []).filter((event) => event.status !== 'announced');
  return {
    ...calendar,
    ...(extra.length ? { announcedSource: 'data/schedules/indy-nxt-announced.json' } : {}),
    events: [...own, ...extra]
  };
};

export const buildIndyNxtCalendar = (data, { announced = null } = {}) => {
  const tracks = new Map(data.tracks.map((track) => [track.id, track]));
  return withAnnouncedEvents({
    schemaVersion: 'brycecast.indyNxtCalendar.v1', sourceUpdatedAt: data.updatedAt,
    source: 'data/career/career.dataset.json',
    events: data.events.filter((event) => event.seriesId === 'series_indy_nxt').map((event) => ({
      id: event.id, eventId: event.id, eventName: event.name,
      seasonYear: event.seasonYear, eventStartDate: event.eventStartDate,
      eventEndDate: event.eventEndDate ?? event.eventStartDate,
      track: { id: event.trackId, name: tracks.get(event.trackId)?.name ?? null },
      timezone: event.timezone ?? tracks.get(event.trackId)?.timezone ?? null,
      sourceRefs: event.provenanceRefs ?? []
    }))
  }, announced);
};
