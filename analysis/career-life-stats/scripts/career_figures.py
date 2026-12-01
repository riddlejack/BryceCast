"""Career figures for the Career page: each a value, a class and a plain "how".

Called by build_career_life_stats.py after the corrected session ledger, race
ledger and travel legs exist. Everything here is computed from the canonical
dataset and those ledgers; the only hand-kept inputs are the birth date below
and data/driver_record_variants.csv (the driver records that look like one
person entered twice).

Classes on the page:
  counted        exact from the data
  lower_bound    the true figure is at least this
  modelled_range an estimate built on stated assumptions
"""

from __future__ import annotations

import csv
import datetime as dt
import math
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

# Per Jack, November 14, 2026; year to confirm. Used only for the
# "share of his life" figures. Not in the canonical dataset (dateOfBirth is null).
BIRTH_DATE = dt.date(2003, 9, 30)
BIRTH_DATE_PROVENANCE = "per Jack, November 14, 2026; year to confirm"

LITRES_PER_US_GALLON = 3.785411784
EQUATOR_MILES = 24901.0
DAYTONA_CORNERS_FALLBACK = None  # Daytona's corner count comes from the dataset track row.


def parse_duration(value: Any) -> float | None:
    """Seconds from the dataset's time formats; None when there is no time.

    MM:SS.sss and M:SS.sss (Euroformula, Formula Ford, GB3 2021), HH:MM:SS.ssss
    (INDY NXT), MM:SS:mmm with milliseconds after a colon (GB3 2022),
    H:MM:SS.sss (Daytona car) and SS.sss. A cell holding two times keeps the first.
    """
    if value is None:
        return None
    text = str(value).strip()
    if not text or not re.match(r"^\d", text):
        return None
    text = text.split()[0]
    parts = text.split(":")
    try:
        if len(parts) == 1:
            return float(parts[0])
        if len(parts) == 2:
            return int(parts[0]) * 60 + float(parts[1])
        if len(parts) == 3:
            if "." in parts[2]:
                return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
            if len(parts[2]) == 3:
                return int(parts[0]) * 60 + int(parts[1]) + int(parts[2]) / 1000
    except ValueError:
        return None
    raise ValueError(f"Unrecognised time format: {value!r}")


def parse_date(value: Any) -> dt.date | None:
    if not value:
        return None
    text = str(value)
    match = re.match(r"(\d{4})-(\d{2})-(\d{2})", text)
    if match:
        return dt.date(*map(int, match.groups()))
    match = re.match(r"(\d{1,2})/(\d{1,2})/(\d{4})", text)
    if match:
        return dt.date(int(match[3]), int(match[1]), int(match[2]))
    raise ValueError(f"Unrecognised date: {value!r}")


def iso_week_id(day: dt.date) -> str:
    year, week, _ = day.isocalendar()
    return f"{year}-W{week:02d}"


def monday_of(day: dt.date) -> dt.date:
    return day - dt.timedelta(days=day.weekday())


def hm(seconds: float) -> str:
    minutes = int(round(seconds / 60))
    return f"{minutes // 60} h {minutes % 60} min"


SERIES_WORDS = {
    1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven",
    8: "eight", 9: "nine", 10: "ten", 11: "eleven", 12: "twelve",
}


def fmt_int(value: int) -> str:
    return f"{value:,}"


def fmt_1(value: float) -> str:
    return f"{value:,.1f}"


def fmt_whole(value: float) -> str:
    """A counted or modelled value as a headline: the nearest whole number."""
    return f"{int(round(value)):,}"


def fmt_floor(value: float) -> str:
    """An "at least" value as a headline: rounded down, so the floor stays a floor."""
    return f"{math.floor(value):,}"


def hm_floor(seconds: float) -> str:
    """An "at least" duration, rounded down to the whole minute."""
    minutes = math.floor(seconds / 60)
    return f"{minutes // 60} h {minutes % 60} min"


def lap_text(seconds: float) -> str:
    """"25.8454 seconds" or "1:05.056": thousandths, or the fourth place where the sheet has one."""
    minutes, rest = divmod(round(seconds, 4), 60)
    text = f"{rest:.4f}".removesuffix("0")
    if not minutes:
        return f"{text} seconds"
    whole, decimals = text.split(".")
    return f"{int(minutes)}:{whole.zfill(2)}.{decimals}"


def ordinal(value: int) -> str:
    suffix = "th" if 10 <= value % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(value % 10, "th")
    return f"{value}{suffix}"


def long_date(day: dt.date) -> str:
    return f"{day:%B} {day.day}, {day.year}"


def gap_seconds(value: Any) -> float | None:
    """A published gap to the leader in seconds; None for a lap count or a blank."""
    text = str(value if value is not None else "").strip().lstrip("+")
    return parse_duration(text) if re.fullmatch(r"[0-9:.]+", text) else None


def pct(part: float, whole: float) -> float:
    return round(100 * part / whole, 1)


def years_between(born: dt.date, day: dt.date) -> int:
    return day.year - born.year - ((day.month, day.day) < (born.month, born.day))


def figure(
    fid: str,
    label: str,
    cls: str,
    unit: str,
    display: str,
    how: str,
    *,
    value: float | int | None = None,
    low: float | None = None,
    base: float | None = None,
    high: float | None = None,
    denominator: tuple[float | int, str] | None = None,
    parts: list[tuple[str, float | int]] | None = None,
    scope: str = "career",
    caveat: str | None = None,
    record: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if cls not in {"counted", "lower_bound", "modelled_range"}:
        raise ValueError(f"Bad class {cls} on {fid}")
    if cls == "modelled_range" and (low is None or high is None):
        raise ValueError(f"Modelled range {fid} needs low and high")
    if cls != "modelled_range" and value is None and low is None:
        raise ValueError(f"Figure {fid} needs a value")
    item = {
        "id": fid,
        "label": label,
        "class": cls,
        "unit": unit,
        "value": value,
        "range": None if low is None else {"low": low, "base": base, "high": high},
        "display": display,
        "denominator": None if denominator is None else {"value": denominator[0], "unit": denominator[1]},
        "parts": None if parts is None else [{"label": name, "value": amount} for name, amount in parts],
        "scope": scope,
        "how": how,
        "caveat": caveat,
    }
    # The one race or session a record figure comes from; other figures have none.
    return item if record is None else {**item, "record": record}


# A race he finished on track: the only status whose time can be set against another car's.
FINISHED = "running"
# Official reasons a car stopped, and the words the page groups them under.
RETIRED = {"contact": "after contact", "crash": "after contact", "mechanical": "mechanical", "dnf": "other reason"}


def session_day(session: dict[str, Any], event: dict[str, Any]) -> dt.date | None:
    return (
        parse_date(session.get("actualStart") or session.get("scheduledStart"))
        or parse_date(event.get("eventEndDate") or event.get("eventStartDate"))
    )


def closest_finish(
    *, dataset: dict[str, Any], bryce_id: str, race_results: list[dict[str, Any]],
    sessions: dict[str, dict[str, Any]], events: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """The smallest gap to another car at the flag, over every race that publishes one.

    Both cars must be classified as running, on the same lap, and not the same car
    (a Daytona co-driver). The gap is the difference of the two official race times;
    where a sheet prints gaps to the winner and no times (FROC), the difference of
    those gaps. Official times carry any time penalty.
    """
    by_session: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in dataset["results"]:
        by_session[row["sessionId"]].append(row)

    def behind_leader(row: dict[str, Any]) -> float | None:
        return 0.0 if row.get("finishPosition") == 1 and gap_seconds(row.get("gapToLeader")) is None else gap_seconds(row.get("gapToLeader"))

    missing: Counter[str] = Counter()
    found: list[tuple[float, dt.date, str, dict[str, Any], dict[str, Any], str]] = []
    for mine in race_results:
        if mine.get("status") != FINISHED or mine.get("finishPosition") is None or mine.get("lapsCompleted") is None:
            missing["not running at the finish"] += 1
            continue
        rivals = [
            row for row in by_session[mine["sessionId"]]
            if row.get("driverId") != bryce_id
            and row.get("status") == FINISHED
            and row.get("finishPosition") is not None
            and row.get("lapsCompleted") == mine["lapsCompleted"]
            and (row.get("carId") is None or row.get("carId") != mine.get("carId"))
        ]
        gaps = []
        for row in rivals:
            own, other = parse_duration(mine.get("totalTime")), parse_duration(row.get("totalTime"))
            basis = "official race times"
            if own is None or other is None:
                own, other, basis = behind_leader(mine), behind_leader(row), "published gaps to the winner"
            if own is not None and other is not None:
                gaps.append((round(abs(own - other), 4), row["finishPosition"], row, basis))
        if not gaps:
            missing["no time published" if rivals else "no other car on his lap"] += 1
            continue
        gap, _, rival, basis = min(gaps, key=lambda entry: entry[:2])
        session = sessions[mine["sessionId"]]
        day = session_day(session, events[session["eventId"]])
        if day is None:
            raise ValueError(f"Race {mine['sessionId']} has no date")
        found.append((gap, day, mine["sessionId"], mine, rival, basis))
    if not found:
        raise ValueError("No race publishes a gap at the finish")
    gap, day, session_id, mine, rival, basis = min(found, key=lambda entry: entry[:3])
    return {
        "gap": gap, "day": day, "sessionId": session_id, "mine": mine, "rival": rival, "basis": basis,
        "races": len(found), "missing": missing,
    }


def fastest_lap_speed(
    *, dataset: dict[str, Any], bryce_id: str, daytona_session: str, ledger_rows: list[dict[str, Any]],
    results_by_session: dict[str, dict[str, Any]], bryce_quali: dict[str, dict[str, Any]],
    sessions: dict[str, dict[str, Any]], events: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """The highest average speed over one of his laps, in any official session.

    Speed is the session's lap length (the ledger's, which follows the layout it ran
    on) divided by his best official lap there. Oval qualifying that publishes only
    its timed laps uses the faster of them. At Daytona only his own laps count: the
    sheet's best lap belongs to the shared car.
    """
    daytona_laps = [
        parse_duration(lap.get("lapTime")) for lap in dataset["lapSamples"]
        if lap.get("sessionId") == daytona_session and lap.get("driverId") == bryce_id
    ]
    found: list[tuple[float, dt.date, str, float, dict[str, Any]]] = []
    undated: list[str] = []
    for row in ledger_rows:
        session_id = row["sessionId"]
        sources = [results_by_session.get(session_id) or {}, bryce_quali.get(session_id) or {}]
        if session_id == daytona_session:
            times = daytona_laps
        else:
            times = [parse_duration(source.get("bestLapTime")) for source in sources]
            if not any(times):
                times = [
                    parse_duration((source.get("raw") or {}).get(f"qualLap{index}"))
                    for source in sources for index in range(1, 5)
                ]
        times = [value for value in times if value]
        if not times:
            continue
        seconds = min(times)
        session = sessions[session_id]
        day = session_day(session, events[session["eventId"]])
        if day is None:
            undated.append(session_id)
            continue
        found.append((float(row["lengthMi"]) / seconds * 3600, day, session_id, seconds, row))
    if undated:
        raise ValueError(f"Sessions with a lap time have no date: {', '.join(undated)}")
    if not found:
        raise ValueError("No session publishes a lap time of his")
    speed, day, session_id, seconds, row = max(found, key=lambda entry: (entry[0], -entry[1].toordinal(), entry[2]))
    return {"speed": speed, "day": day, "sessionId": session_id, "seconds": seconds, "row": row, "sessions": len(found)}


def build_career_figures(
    *,
    dataset: dict[str, Any],
    bryce_id: str,
    daytona_session: str,
    race_rows: list[dict[str, Any]],
    ledger_rows: list[dict[str, Any]],
    travel_rows: list[dict[str, Any]],
    fuel_rows: list[dict[str, Any]],
    assumptions_for: Any,
    facts_by_track: dict[str, dict[str, str]],
    variants_path: Path,
) -> dict[str, Any]:
    sessions = {row["id"]: row for row in dataset["sessions"]}
    events = {row["id"]: row for row in dataset["events"]}
    tracks = {row["id"]: row for row in dataset["tracks"]}
    drivers = {row["id"]: row for row in dataset["drivers"]}
    bryce_results = [row for row in dataset["results"] if row.get("driverId") == bryce_id]
    bryce_quali = {
        row["sessionId"]: row for row in dataset.get("qualifyingResults", []) if row.get("driverId") == bryce_id
    }
    results_by_session = {row["sessionId"]: row for row in bryce_results}
    race_results = [row for row in bryce_results if sessions[row["sessionId"]]["sessionType"] == "race"]
    race_ids = {row["sessionId"] for row in race_results}
    race_count = len(race_results)
    race_series_count = len({events[sessions[sid]["eventId"]]["seriesId"] for sid in race_ids})
    race_by_session = {row["sessionId"]: row for row in race_rows}

    # ---- Results ------------------------------------------------------------
    finishes = [row.get("finishPosition") for row in race_results]
    wins = sum(1 for pos in finishes if pos == 1)
    podiums = sum(1 for pos in finishes if pos is not None and pos <= 3)
    top_tens = sum(1 for pos in finishes if pos is not None and pos <= 10)

    # ---- Distance -----------------------------------------------------------
    race_laps = sum(int(row["personalLaps"] or 0) for row in race_rows)
    race_miles = round(sum(float(row["personalMiles"] or 0) for row in race_rows), 1)

    corners = 0
    for row in race_rows:
        track = tracks[events[sessions[row["sessionId"]]["eventId"]]["trackId"]]
        if track.get("cornerCount") is None:
            raise ValueError(f"Track {track['id']} ({track.get('name')}) has no cornerCount")
        corners += int(row["personalLaps"] or 0) * int(track["cornerCount"])

    # ---- Time in the car ----------------------------------------------------
    daytona_lap_seconds = [
        parse_duration(lap.get("lapTime"))
        for lap in dataset["lapSamples"]
        if lap.get("sessionId") == daytona_session and lap.get("driverId") == bryce_id
    ]
    daytona_lap_seconds = [value for value in daytona_lap_seconds if value is not None]
    daytona_laps = int(race_by_session[daytona_session]["personalLaps"])
    if len(daytona_lap_seconds) != daytona_laps:
        raise ValueError(f"Daytona lap times ({len(daytona_lap_seconds)}) must match his {daytona_laps} stint laps")

    timed_seconds = 0.0
    timed_races = 0
    untimed_seconds = 0.0
    untimed_races = 0
    for result in race_results:
        laps = int(race_by_session[result["sessionId"]]["personalLaps"] or 0)
        if result["sessionId"] == daytona_session:
            timed_seconds += sum(daytona_lap_seconds)
            timed_races += 1
            continue
        total = parse_duration(result.get("totalTime"))
        if total is not None:
            timed_seconds += total
            timed_races += 1
            continue
        best = parse_duration(result.get("bestLapTime"))
        if laps > 0 and best is not None:
            untimed_seconds += laps * best
            untimed_races += 1
    all_race_seconds = timed_seconds + untimed_seconds
    races_with_time = timed_races + untimed_races

    other_session_seconds = 0.0
    other_sessions = 0
    for row in ledger_rows:
        if row["sessionType"] == "race" or row["confidenceClass"] not in {"observed_exact", "observed_lower_bound"}:
            continue
        laps = int(row["lapsFloor"] or 0)
        result = results_by_session.get(row["sessionId"])
        best = parse_duration(result.get("bestLapTime")) if result else None
        if best is None and row["sessionId"] in bryce_quali:
            best = parse_duration(bryce_quali[row["sessionId"]].get("bestLapTime"))
        if laps > 0 and best is not None:
            other_session_seconds += laps * best
            other_sessions += 1
    all_session_hours = (all_race_seconds + other_session_seconds) / 3600

    # ---- People -------------------------------------------------------------
    variant_rows = []
    with variants_path.open(newline="") as handle:
        variant_rows = list(csv.DictReader(handle))

    def people(session_ids: set[str]) -> dict[str, int]:
        others = {
            row["driverId"] for row in dataset["results"]
            if row["sessionId"] in session_ids and row.get("driverId") and row["driverId"] != bryce_id
        }
        artifacts = {row["driverId"] for row in variant_rows if row["kind"] == "parsing_artifact"} & others
        groups: dict[str, set[str]] = defaultdict(set)
        for row in variant_rows:
            if row["kind"] == "possible_variant" and row["driverId"] in others:
                groups[row["groupId"]].add(row["driverId"])
        extra = sum(len(members) - 1 for members in groups.values() if members)
        high = len(others) - len(artifacts)
        return {"records": len(others), "low": high - extra, "high": high}

    all_people = people(race_ids)
    single_seater_people = people(race_ids - {daytona_session})

    # The odometer's dots, one per driver (round 2, November 17; duplicate records folded by scripts/backfill-driver-identities.mjs):
    # single-seater rivals first, in the order he first raced them, each with
    # the series of that first race; then the drivers met only at Daytona.
    def session_start(session_id: str) -> str:
        session = sessions[session_id]
        return session.get("actualStart") or session.get("scheduledStart") or events[session["eventId"]]["eventStartDate"]

    def display_name(raw: str) -> str:
        """The timing sheets print surnames in capitals ("Kevan McLURG", "David MCARTHUR",
        "Daniel MacKINTOSH"). Cased for reading: Mc always takes a capital after it
        ("McLurg", "McArthur"); Mac does only where the sheet itself splits it ("MacKintosh"),
        since an all-capital MACKLIN or MACPHERSON can't say which it is; Roman numerals and
        initials stay as they are written ("John Robinson II", "JM Correa")."""
        roman = re.compile(r"^(?:II|III|IV|VI{0,3}|IX|X)[.,]?$")

        def cap(run: str) -> str:
            return run[:1].upper() + run[1:].lower()

        def word(token: str) -> str:
            if roman.match(token):
                return token
            if not re.search(r"[A-Z]{2,}", token):
                return token
            mc = re.match(r"^(\(?)(Mc|MC)([A-Za-z].*)$", token)
            if mc:
                return mc.group(1) + "Mc" + re.sub(r"[A-Za-z]+", lambda m: cap(m.group(0)), mc.group(3))
            mac = re.match(r"^(\(?)Mac([A-Z].*)$", token)
            if mac:
                return mac.group(1) + "Mac" + re.sub(r"[A-Za-z]+", lambda m: cap(m.group(0)), mac.group(2))
            return re.sub(r"[A-Za-z]+", lambda m: cap(m.group(0)), token)

        tokens = raw.split()
        # A given name in capitals of up to three letters is initials ("JM Correa", "PJ Hyett").
        return " ".join(token if i == 0 and len(tokens) > 1 and re.fullmatch(r"[A-Z]{2,3}", token) else word(token) for i, token in enumerate(tokens))

    variant_kind = {row["driverId"]: row["kind"] for row in variant_rows}
    first_met: dict[str, str] = {}
    together: Counter[str] = Counter()
    results_by_race: dict[str, list[str]] = defaultdict(list)
    for row in dataset["results"]:
        if row["sessionId"] in race_ids and row.get("driverId") and row["driverId"] != bryce_id:
            results_by_race[row["sessionId"]].append(row["driverId"])
    for session_id in sorted(race_ids, key=lambda sid: (session_start(sid), sid)):
        for driver_id in set(results_by_race[session_id]):
            together[driver_id] += 1
            if session_id != daytona_session:
                first_met.setdefault(driver_id, session_id)
    single_ids = sorted(first_met, key=lambda did: (session_start(first_met[did]), first_met[did], display_name(drivers[did]["displayName"])))
    daytona_ids = sorted(set(together) - set(first_met), key=lambda did: display_name(drivers[did]["displayName"]))
    if len(single_ids) != single_seater_people["records"] or len(single_ids) + len(daytona_ids) != all_people["records"]:
        raise ValueError("Driver dots disagree with the driver-record counts")
    dot_series: list[str] = []
    dot_rows: list[list[Any]] = []
    for driver_id in [*single_ids, *daytona_ids]:
        session_id = first_met.get(driver_id, daytona_session)
        series_id = events[sessions[session_id]["eventId"]]["seriesId"]
        if series_id not in dot_series:
            dot_series.append(series_id)
        kind = variant_kind.get(driver_id, "")
        dot_rows.append([
            display_name(drivers[driver_id]["displayName"]),
            dot_series.index(series_id),
            int(session_start(session_id)[:4]),
            together[driver_id],
            {"parsing_artifact": "artifact", "possible_variant": "variant"}.get(kind, ""),
        ])
    other_drivers = {
        "how": "One row per other driver record on the results of his races: name, the series of the first race they shared "
        "(single-seaters first, in the order he met them; then the drivers met only at Daytona), its year, the races they shared, "
        "and a flag for a garbled entry ('artifact') or a likely second spelling of one person ('variant').",
        "columns": ["name", "seriesIndex", "year", "racesTogether", "flag"],
        "singleSeaterCount": len(single_ids),
        "series": dot_series,
        "rows": dot_rows,
    }

    # ---- Venues and travel --------------------------------------------------
    venues = {row["trackName"] for row in race_rows}
    countries = {row["country"] for row in race_rows}
    great_circle = round(sum(float(row["greatCircleMiles"]) for row in travel_rows), 1)
    route_low = round(sum(float(row["routeAdjustedLowMiles"]) for row in travel_rows), 1)
    route_base = round(sum(float(row["routeAdjustedBaseMiles"]) for row in travel_rows), 1)
    route_high = round(sum(float(row["routeAdjustedHighMiles"]) for row in travel_rows), 1)

    # ---- Days and weeks -----------------------------------------------------
    race_event_ids = sorted({sessions[row["sessionId"]]["eventId"] for row in race_results})
    event_days: set[dt.date] = set()
    event_days_by_event: dict[str, list[dt.date]] = {}
    for event_id in race_event_ids:
        event = events[event_id]
        start, end = parse_date(event["eventStartDate"]), parse_date(event.get("eventEndDate") or event["eventStartDate"])
        days = []
        day = start
        while day <= end:
            days.append(day)
            day += dt.timedelta(days=1)
        event_days_by_event[event_id] = days
        event_days.update(days)
    span_start, span_end = min(event_days), max(event_days)
    span_days = (span_end - span_start).days + 1

    session_days: set[dt.date] = set()
    undated_sessions = 0
    for session_id in {row["sessionId"] for row in bryce_results} | set(bryce_quali):
        session = sessions[session_id]
        day = parse_date(session.get("actualStart")) or parse_date(session.get("scheduledStart"))
        if day is None:
            undated_sessions += 1
        else:
            session_days.add(day)

    def weeks_between(first: dt.date, last: dt.date) -> list[dt.date]:
        mondays = []
        monday = monday_of(first)
        while monday <= last:
            mondays.append(monday)
            monday += dt.timedelta(days=7)
        return mondays

    span_mondays = weeks_between(span_start, span_end)
    event_week_ids = {iso_week_id(day) for day in event_days}

    # ---- Fuel (modelled) ----------------------------------------------------
    def litres(rows: list[dict[str, Any]], miles_key: str) -> list[float]:
        km_by_group: dict[tuple[str, int], float] = defaultdict(float)
        for row in rows:
            km_by_group[(row["seriesId"], int(row["seasonYear"]))] += float(row[miles_key] or 0) * 1.609344
        totals = [0.0, 0.0, 0.0]
        for (series_id, year), km in km_by_group.items():
            assumption = assumptions_for(series_id, year)
            for index, key in enumerate(("fuelLowLPer100Km", "fuelBaseLPer100Km", "fuelHighLPer100Km")):
                totals[index] += km * float(assumption[key]) / 100
        return totals

    race_litres = litres(race_rows, "personalMiles")
    # Same rates as estimated_fuel_burned.csv, summed before rounding.
    session_litres = litres(ledger_rows, "milesFloor")
    table_litres = [
        sum(float(row[key]) for row in fuel_rows)
        for key in ("estimatedFuelLowLiters", "estimatedFuelBaseLiters", "estimatedFuelHighLiters")
    ]
    if any(abs(left - right) > 0.5 for left, right in zip(session_litres, table_litres)):
        raise ValueError(f"Session fuel {session_litres} disagrees with the fuel table {table_litres}")
    race_gallons = [round(value / LITRES_PER_US_GALLON) for value in race_litres]
    session_gallons = [round(value / LITRES_PER_US_GALLON) for value in session_litres]

    # ---- INDY NXT incidents and penalties -----------------------------------
    indy_race_ids = {
        sid for sid in race_ids if events[sessions[sid]["eventId"]]["seriesId"] == "series_indy_nxt"
    }
    my_incidents = [
        row for row in dataset.get("incidents", [])
        if row.get("sessionId") in race_ids
        and (row.get("driverId") == bryce_id or bryce_id in (row.get("otherDriverIds") or []))
    ]
    outside_indy = [row for row in my_incidents if row["sessionId"] not in indy_race_ids]
    if outside_indy:
        raise ValueError("Incident rows outside INDY NXT appeared; the INDY NXT-only figures need rewording")
    cautions = [row for row in my_incidents if str(row.get("incidentType", "")).startswith("caution")]

    def caution_cause(row: dict[str, Any]) -> str:
        match = re.search(r"\bfor (\w+)", row.get("description") or "")
        return match.group(1).lower() if match else "unknown"

    caution_causes = Counter(caution_cause(row) for row in cautions)
    # A race he did not start (dns) is not one he retired from.
    retired_status = Counter(
        row.get("status") for row in race_results if row["sessionId"] in indy_race_ids and row.get("status") in RETIRED
    )
    retirements: Counter[str] = Counter()
    for status, count in retired_status.items():
        retirements[RETIRED[status]] += count
    # The importer writes an incident row for these two; they must say the same.
    reported = {"contact", "mechanical"}
    incident_retirements = Counter(
        row["incidentType"] for row in my_incidents if row.get("driverId") == bryce_id and row.get("incidentType") in reported
    )
    if incident_retirements != Counter({key: count for key, count in retired_status.items() if key in reported}):
        raise ValueError(f"INDY NXT retirement incidents {dict(incident_retirements)} disagree with result status {dict(retired_status)}")
    penalties = [
        row for row in dataset.get("penalties", [])
        if row.get("driverId") == bryce_id and row.get("sessionId") in race_ids
    ]
    if any(row["sessionId"] not in indy_race_ids for row in penalties):
        raise ValueError("Penalty rows outside INDY NXT appeared; the INDY NXT-only figure needs rewording")
    contact_cautions = caution_causes.get("contact", 0)
    spin_cautions = caution_causes.get("spin", 0)
    other_cautions = len(cautions) - contact_cautions - spin_cautions
    penalty_reasons = Counter(str(row.get("reason") or "no published reason").strip().lower() for row in penalties)
    penalty_text = (
        f"{'Both' if len(penalties) == 2 else f'All {SERIES_WORDS.get(len(penalties), len(penalties))}'} were for {next(iter(penalty_reasons))}."
        if len(penalty_reasons) == 1 and len(penalties) > 1
        else "; ".join(f"{count} for {reason}" for reason, count in penalty_reasons.most_common()) + "." if penalties else "None."
    )

    # ---- Records ------------------------------------------------------------
    closest = closest_finish(
        dataset=dataset, bryce_id=bryce_id, race_results=race_results, sessions=sessions, events=events
    )
    fastest = fastest_lap_speed(
        dataset=dataset, bryce_id=bryce_id, daytona_session=daytona_session, ledger_rows=ledger_rows,
        results_by_session=results_by_session, bryce_quali=bryce_quali, sessions=sessions, events=events,
    )
    gap_text = f"{closest['gap']:.3f}" if round(closest["gap"], 3) > 0 else f"{closest['gap']:.4f}"
    closest_event = events[sessions[closest["sessionId"]]["eventId"]]
    closest_reasons = [
        {
            "no time published": f"{count} publish no race times",
            "no other car on his lap": f"in {count} no other car finished on his lap",
            "not running at the finish": f"in {count} he was not running at the finish",
        }[reason]
        for reason, count in sorted(closest["missing"].items(), key=lambda entry: (-entry[1], entry[0]))
    ]
    closest_missing = " and ".join([", ".join(closest_reasons[:-1]), closest_reasons[-1]] if len(closest_reasons) > 1 else closest_reasons)

    # ---- Figures -------------------------------------------------------------
    first_race = min(race_results, key=lambda row: sessions[row["sessionId"]].get("actualStart") or sessions[row["sessionId"]].get("scheduledStart") or "")
    last_race = max(race_results, key=lambda row: sessions[row["sessionId"]].get("actualStart") or sessions[row["sessionId"]].get("scheduledStart") or "")
    first_race_day = parse_date(sessions[first_race["sessionId"]].get("actualStart") or sessions[first_race["sessionId"]].get("scheduledStart"))
    last_race_day = parse_date(sessions[last_race["sessionId"]].get("actualStart") or sessions[last_race["sessionId"]].get("scheduledStart"))
    if last_race_day > span_end or first_race_day < span_start:
        raise ValueError("Race dates fall outside the event-day span")

    figures = [
        figure(
            "races", "Races", "counted", "races", fmt_int(race_count),
            f"Every race he has a result in, across {SERIES_WORDS.get(race_series_count, fmt_int(race_series_count))} series. Heats are not counted.",
            value=race_count,
        ),
        figure(
            "wins", "Wins", "counted", "races", fmt_int(wins),
            "Races where he was classified first.",
            value=wins, denominator=(race_count, "races"),
        ),
        figure(
            "podiums", "Podiums", "counted", "races", fmt_int(podiums),
            "Races where he finished in the top three.",
            value=podiums, denominator=(race_count, "races"),
        ),
        figure(
            "topTens", "Top tens", "counted", "races", fmt_int(top_tens),
            "Races where he finished tenth or better.",
            value=top_tens, denominator=(race_count, "races"),
        ),
        figure(
            "raceLaps", "Race laps", "counted", "laps", fmt_int(race_laps),
            "His laps in every race added up. At Daytona only the laps he drove himself count.",
            value=race_laps,
            caveat="Daytona counts his 142 laps, not the 780 the shared car ran.",
        ),
        figure(
            "raceMiles", "Miles raced", "counted", "miles", fmt_whole(race_miles),
            f"Each race's laps times that track's length, added up race by race: {fmt_1(race_miles)} miles to the tenth.",
            value=race_miles,
            caveat=f"About {round(100 * race_miles / EQUATOR_MILES)}% of one trip around the equator.",
        ),
        figure(
            "raceCorners", "Corners in races", "counted", "corners", fmt_int(corners),
            "His laps in each race times the number of numbered turns on that track.",
            value=corners,
            caveat="The turn counts come from each track's published layout; an oval counts as four corners.",
        ),
        figure(
            "raceTimeTimed", "Time racing, timed races", "counted", "hours", hm(timed_seconds),
            "The official race time from the start to his finish, added up over the races that publish one.",
            value=round(timed_seconds / 3600, 2), parts=[("races covered", timed_races), ("races in all", race_count)],
            caveat=f"Covers {timed_races} of {race_count} races and includes time behind the safety car.",
        ),
        figure(
            "raceTimeAll", "Time racing, all races", "lower_bound", "hours", f"{hm_floor(all_race_seconds)}+",
            "The timed races, plus his laps times his best lap for the races with no official time.",
            value=round(all_race_seconds / 3600, 2), parts=[("races covered", races_with_time), ("races in all", race_count)],
            caveat=(
                f"Covers {races_with_time} of {race_count} races; the other {race_count - races_with_time} had no laps. "
                "Real laps are slower than his best, so the true time is longer."
            ),
        ),
        figure(
            "sessionHours", "Time on track, all official sessions", "lower_bound", "hours",
            f"{fmt_floor(all_session_hours)} h+",
            "Race time, plus his laps times his best lap in every practice, qualifying and test session with a lap count: "
            f"{all_session_hours:,.1f} hours to the tenth.",
            value=round(all_session_hours, 1),
            caveat="Leaves out sessions with no lap count and every private test.",
        ),
        figure(
            "fastestLapSpeed", "Fastest lap, average speed", "counted", "mph", f"{fmt_whole(fastest['speed'])} mph",
            "The length of the lap divided by his best lap time, over every official session. His fastest was "
            f"{lap_text(fastest['seconds'])} around the {fastest['row']['lengthMi']} miles of {fastest['row']['trackName']} "
            f"on {long_date(fastest['day'])}: {fmt_1(fastest['speed'])} mph to the tenth.",
            value=round(fastest["speed"], 3), denominator=(fastest["sessions"], "official sessions with his lap time"),
            caveat=(
                (f"The other {len(ledger_rows) - fastest['sessions']} of his sessions have none. " if len(ledger_rows) > fastest["sessions"] else "")
                + "It is the speed around the whole lap, not the top speed on a straight."
            ),
            record={
                "sessionId": fastest["sessionId"], "date": fastest["day"].isoformat(), "trackId": fastest["row"]["trackId"],
                "lapSeconds": round(fastest["seconds"], 4), "lengthMi": float(fastest["row"]["lengthMi"]),
            },
        ),
        figure(
            "closestFinish", "Closest finish", "counted", "seconds", f"{gap_text} s",
            "The smallest gap between him and another car at the finish, both running on the same lap. It was "
            f"{gap_text} seconds at {facts_by_track[closest_event['trackId']]['trackName']} on {long_date(closest['day'])}: "
            f"he was {ordinal(int(closest['mine']['finishPosition']))} and {drivers[closest['rival']['driverId']]['displayName']} "
            f"{ordinal(int(closest['rival']['finishPosition']))}.",
            value=closest["gap"], denominator=(closest["races"], "races with a published gap"),
            caveat=(
                (f"Of his other {race_count - closest['races']} races, {closest_missing}. " if closest_missing else "")
                + "Official race times include any time penalty."
            ),
            record={
                "sessionId": closest["sessionId"], "date": closest["day"].isoformat(), "otherDriverId": closest["rival"]["driverId"],
                "finishPosition": int(closest["mine"]["finishPosition"]),
                "otherFinishPosition": int(closest["rival"]["finishPosition"]), "basis": closest["basis"],
            },
        ),
        figure(
            "otherDriverRecords", "Other drivers in his races", "counted", "driver records", fmt_int(all_people["records"]),
            "Every other driver name on the results of the races he was in, counted once each.",
            value=all_people["records"], low=all_people["low"], high=all_people["high"],
            caveat=(
                f"Some names appear twice under different spellings, so this is between "
                f"{all_people['low']} and {all_people['high']} people. "
                f"{fmt_int(all_people['records'] - single_seater_people['records'])} of the names are from the one 24-hour race at Daytona."
            ),
        ),
        figure(
            "otherDriverRecordsSingleSeater", "Other drivers, leaving out Daytona", "counted", "driver records",
            fmt_int(single_seater_people["records"]),
            "The same count without the Daytona 24-hour race, so only the drivers he raced in single-seaters.",
            value=single_seater_people["records"], low=single_seater_people["low"], high=single_seater_people["high"],
            caveat=f"Between {single_seater_people['low']} and {single_seater_people['high']} people, for the same reason.",
        ),
        figure(
            "venues", "Tracks", "counted", "tracks", fmt_int(len(venues)),
            "Different circuits he has raced at. Two layouts at one circuit count once.",
            value=len(venues),
        ),
        figure(
            "countries", "Countries", "counted", "countries", fmt_int(len(countries)),
            "Countries those circuits are in.",
            value=len(countries),
        ),
        figure(
            "milesBetweenTracks", "Miles between tracks", "lower_bound", "miles", f"{fmt_floor(great_circle)}+",
            "A straight line from each race's track to the next race's track, added up in date order: "
            f"{fmt_1(great_circle)} miles to the tenth.",
            value=great_circle,
            caveat="The least distance anyone could cover between his races, not his real travel: trips home and testing are left out.",
        ),
        figure(
            "milesBetweenTracksByRoad", "Miles between tracks, by road and air", "modelled_range", "miles",
            f"{fmt_whole(route_low)} to {fmt_whole(route_high)}",
            "The straight lines stretched to allow for roads on short trips and flight paths on long ones.",
            low=route_low, base=route_base, high=route_high,
            caveat="The stretch factors are assumptions. Still only track to track, not his real travel.",
        ),
        figure(
            "eventDays", "Days at race meetings", "counted", "days", fmt_int(len(event_days)),
            "Every day from the first to the last day of each race meeting, counting a day once even when two meetings share it.",
            value=len(event_days), denominator=(span_days, "days"),
            caveat=f"Out of the {span_days:,} days from his first race meeting to his last.",
        ),
        figure(
            "sessionDays", "Days he was on track", "counted", "days", fmt_int(len(session_days)),
            "Different dates on which he ran in at least one official session.",
            value=len(session_days), denominator=(span_days, "days"),
            caveat=f"{undated_sessions} sessions have no date and are left out.",
        ),
        figure(
            "raceWeeks", "Weeks with a race meeting", "counted", "weeks", fmt_int(len(event_week_ids)),
            "Calendar weeks, Monday to Sunday, that held at least one day of a race meeting.",
            value=len(event_week_ids), denominator=(len(span_mondays), "weeks"),
        ),
        figure(
            "fuelRaces", "Fuel burned in races", "modelled_range", "US gallons",
            f"{fmt_int(race_gallons[0])} to {fmt_int(race_gallons[2])}",
            "His race miles times a low, middle and high guess at how much fuel each car uses per mile.",
            low=race_gallons[0], base=race_gallons[1], high=race_gallons[2],
            caveat="The fuel rates are assumptions, not measurements.",
        ),
        figure(
            "fuelAllSessions", "Fuel burned in all official sessions", "modelled_range", "US gallons",
            f"{fmt_int(session_gallons[0])} to {fmt_int(session_gallons[2])}",
            "The same fuel rates applied to his miles in every practice, qualifying, test and race.",
            low=session_gallons[0], base=session_gallons[1], high=session_gallons[2],
            caveat="The fuel rates are assumptions, and sessions with no lap count are left out.",
        ),
        figure(
            "indyNxtCautions", "Cautions he was named in", "counted", "caution periods", fmt_int(len(cautions)),
            "Safety-car periods in his races where the official report names his car.",
            value=len(cautions),
            parts=[("contact", contact_cautions), ("spin", spin_cautions)] + ([("other", other_cautions)] if other_cautions else []),
            scope="INDY NXT only",
            caveat="Being named does not mean he caused it. Only INDY NXT publishes these reports.",
        ),
        figure(
            "indyNxtRetirements", "Races he retired from", "counted", "races", fmt_int(sum(retirements.values())),
            "INDY NXT races where the official result says he stopped before the finish, and why.",
            value=sum(retirements.values()),
            parts=[("after contact", retirements["after contact"]), ("mechanical", retirements["mechanical"])]
            + ([("other reason", retirements["other reason"])] if retirements["other reason"] else []),
            scope="INDY NXT only", denominator=(len(indy_race_ids), "races"),
        ),
        figure(
            "indyNxtPenalties", "Penalties", "counted", "penalties", fmt_int(len(penalties)),
            "Penalties the INDY NXT stewards gave him in races.",
            value=len(penalties), scope="INDY NXT only", denominator=(len(indy_race_ids), "races"),
            caveat=f"{penalty_text} Other series' penalties are not in the data.",
        ),
    ]

    # ---- Share of his life -------------------------------------------------
    days_alive = (span_end - BIRTH_DATE).days + 1
    life_mondays = weeks_between(BIRTH_DATE, span_end)
    age_first = years_between(BIRTH_DATE, first_race_day)
    age_last = years_between(BIRTH_DATE, span_end)
    life_share = {
        "birthDate": BIRTH_DATE.isoformat(),
        "birthDateProvenance": BIRTH_DATE_PROVENANCE,
        "asOf": span_end.isoformat(),
        "firstRaceDate": first_race_day.isoformat(),
        "lastRaceDate": last_race_day.isoformat(),
        "figures": [
            figure(
                "ageAtFirstRace", "Age at his first race", "counted", "years", f"{age_first}",
                f"His age on {first_race_day:%B} {first_race_day.day}, {first_race_day.year}, the day of his first car race.",
                value=age_first,
            ),
            figure(
                "ageAtLastRace", "Age at his latest race", "counted", "years", f"{age_last}",
                f"His age on {span_end:%B} {span_end.day}, {span_end.year}, the day of his latest race.",
                value=age_last,
            ),
            figure(
                "daysAlive", "Days alive", "counted", "days", fmt_int(days_alive),
                f"Every day from his birth to {span_end:%B} {span_end.day}, {span_end.year}, counting both.",
                value=days_alive,
            ),
            figure(
                "eventDaysShareOfLife", "Days at race meetings, share of his life", "counted", "percent",
                f"{pct(len(event_days), days_alive)}%",
                "His days at race meetings out of every day he has been alive.",
                value=pct(len(event_days), days_alive), denominator=(days_alive, "days"),
                parts=[("days at race meetings", len(event_days))],
            ),
            figure(
                "eventDaysShareOfCareer", "Days at race meetings, share of his racing years", "counted", "percent",
                f"{pct(len(event_days), span_days)}%",
                "His days at race meetings out of every day from his first race meeting to his last.",
                value=pct(len(event_days), span_days), denominator=(span_days, "days"),
                parts=[("days at race meetings", len(event_days))],
            ),
            figure(
                "sessionDaysShareOfLife", "Days on track, share of his life", "counted", "percent",
                f"{pct(len(session_days), days_alive)}%",
                "Days he ran in at least one official session, out of every day he has been alive.",
                value=pct(len(session_days), days_alive), denominator=(days_alive, "days"),
                parts=[("days on track", len(session_days))],
            ),
            figure(
                "sessionDaysShareOfCareer", "Days on track, share of his racing years", "counted", "percent",
                f"{pct(len(session_days), span_days)}%",
                "Days he ran in at least one official session, out of every day from his first race meeting to his last.",
                value=pct(len(session_days), span_days), denominator=(span_days, "days"),
                parts=[("days on track", len(session_days))],
            ),
            figure(
                "weeksLived", "Weeks lived", "counted", "weeks", fmt_int(len(life_mondays)),
                f"Calendar weeks, Monday to Sunday, from the week he was born to the week of {span_end:%B} {span_end.day}, {span_end.year}.",
                value=len(life_mondays),
            ),
            figure(
                "raceWeeksShareOfLife", "Race weeks among the weeks he has lived", "counted", "weeks",
                fmt_int(len(event_week_ids)),
                "Weeks that held at least one day of a race meeting, out of every week he has lived.",
                value=len(event_week_ids), denominator=(len(life_mondays), "weeks"),
            ),
        ],
    }

    # ---- Weeks grid ----------------------------------------------------------
    # Races are placed in the week of their own date (an event can span two weeks).
    finish_by_event_week: dict[tuple[str, str], list[int]] = defaultdict(list)
    races_by_event_week: Counter[tuple[str, str]] = Counter()
    for row in race_results:
        session = sessions[row["sessionId"]]
        day = parse_date(session.get("actualStart") or session.get("scheduledStart")) or parse_date(
            events[session["eventId"]]["eventStartDate"]
        )
        key = (session["eventId"], iso_week_id(day))
        races_by_event_week[key] += 1
        if row.get("finishPosition") is not None:
            finish_by_event_week[key].append(int(row["finishPosition"]))
    week_events: dict[str, list[str]] = defaultdict(list)
    for event_id in race_event_ids:
        for week in sorted({iso_week_id(day) for day in event_days_by_event[event_id]}):
            week_events[week].append(event_id)
    weeks = []
    for monday in span_mondays:
        week = iso_week_id(monday)
        weeks.append(
            {
                "isoWeek": week,
                "monday": monday.isoformat(),
                "races": [
                    {
                        "eventId": event_id,
                        "seriesId": events[event_id]["seriesId"],
                        "eventName": events[event_id]["name"],
                        "raceCount": races_by_event_week[(event_id, week)],
                        "bestFinish": min(finish_by_event_week[(event_id, week)]) if finish_by_event_week[(event_id, week)] else None,
                    }
                    for event_id in sorted(week_events.get(week, []), key=lambda eid: (events[eid]["eventStartDate"], eid))
                ],
            }
        )
    if {week["isoWeek"] for week in weeks if week["races"]} != event_week_ids:
        raise ValueError("Weeks grid race weeks disagree with the race-week count")
    if sum(entry["raceCount"] for week in weeks for entry in week["races"]) != race_count:
        raise ValueError("Weeks grid must place every race exactly once")
    weeks_grid = {
        "firstWeek": weeks[0]["isoWeek"],
        "lastWeek": weeks[-1]["isoWeek"],
        "weekCount": len(weeks),
        "raceWeekCount": len(event_week_ids),
        "how": "One cell per calendar week, Monday to Sunday, from his first race meeting to his latest. A week is filled when it holds a day of a race meeting; each race sits in the week of its own date.",
        "weeks": weeks,
    }

    # ---- Travel legs ---------------------------------------------------------
    legs = []
    running = 0.0
    for index, row in enumerate(travel_rows, start=1):
        miles = float(row["greatCircleMiles"])
        running += miles
        legs.append(
            {
                "index": index,
                "from": {
                    "eventId": row["fromEventId"],
                    "trackName": row["fromTrackName"],
                    "country": row["fromCountry"],
                    "lat": float(row["fromLat"]),
                    "lon": float(row["fromLon"]),
                    "date": row["fromEventStartDate"],
                },
                "to": {
                    "eventId": row["toEventId"],
                    "trackName": row["toTrackName"],
                    "country": row["toCountry"],
                    "lat": float(row["toLat"]),
                    "lon": float(row["toLon"]),
                    "date": row["toEventStartDate"],
                },
                "greatCircleMiles": miles,
                "modeProxy": {"drive_proxy": "drive", "flight_proxy": "flight", "same_venue": "same_venue"}[row["travelModeProxy"]],
                "runningMiles": round(running, 1),
            }
        )
    travel_legs = {
        "legCount": len(legs),
        "totalMiles": round(running, 1),
        "class": "lower_bound",
        "how": "Each leg is a straight line from one race meeting's track to the next one's, in date order. Drive or flight is a rule of thumb (same country and under 750 miles counts as a drive), not how he travelled.",
        "legs": legs,
    }

    # ---- Time in the car, by part (the odometer's time bars) -----------------
    # The parts of raceTimeAll and sessionHours, each formatted the way its
    # figure is: a counted part to the minute, a floor rounded down with a "+".
    time_breakdown = {
        "how": "The parts behind 'Racing' and 'In all sessions'. Official race times are counted; races with no "
        "official time and the other sessions are his laps times his best lap, so each is a floor.",
        "timedRaces": {"display": hm(timed_seconds), "hours": round(timed_seconds / 3600, 2), "count": timed_races},
        "untimedRaces": {"display": f"{hm_floor(untimed_seconds)}+", "hours": round(untimed_seconds / 3600, 2), "count": untimed_races},
        "racesWithoutLaps": race_count - races_with_time,
        "otherSessions": {
            "display": f"{hm_floor(other_session_seconds)}+",
            "hours": round(other_session_seconds / 3600, 2),
            "count": other_sessions,
        },
        "raceCount": race_count,
    }

    checks = {
        "timedRaces": timed_races,
        "untimedRaces": untimed_races,
        "otherSessionsTimed": other_sessions,
        "eventCount": len(race_event_ids),
        "spanDays": span_days,
        "spanWeeks": len(span_mondays),
        "undatedSessions": undated_sessions,
        "raceLitres": [round(value, 1) for value in race_litres],
        "sessionLitres": [round(value, 1) for value in session_litres],
    }
    return {
        "schemaVersion": "brycecast.careerFigures.v1",
        "classes": {
            "counted": "Exact from the data.",
            "lower_bound": "The true figure is at least this.",
            "modelled_range": "An estimate built on stated assumptions.",
        },
        "span": {"firstDay": span_start.isoformat(), "lastDay": span_end.isoformat(), "days": span_days, "weeks": len(span_mondays)},
        "figures": figures,
        "lifeShare": life_share,
        "weeksGrid": weeks_grid,
        "travelLegs": travel_legs,
        "otherDrivers": other_drivers,
        "timeBreakdown": time_breakdown,
        "checks": checks,
    }
