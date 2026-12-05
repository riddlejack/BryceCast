#!/usr/bin/env python3
"""Minute-level weather and track temperature for every INDY NXT session, 2024-2026.

Tiers (full write-up in output/WEATHER_MINUTE.md):
  measured_trackside  RaceTools `$W` records: the INDYCAR timing feed's trackside weather
                      station and track-surface temperature sensors, once a minute. Read
                      read-only from the timing archive (BRYCECAST_LAKE_DATA_ROOT).
  measured_airport_1min
                      NOAA ASOS one-minute observations (NCEI) via the Iowa Environmental
                      Mesonet `asos1min.py` service, nearest one or two stations per venue.
  measured_airport_metar_interp
                      IEM METAR archive (MADIS 5-minute + routine + special) where the
                      one-minute archive has gaps; interpolated between close reports.
  modeled_nwp         NOAA HRRR 15-minute output via the Open-Meteo historical-forecast API.
  modeled_physics     Asphalt surface energy balance written here, driven by ASOS + HRRR.
  derived             Arithmetic on the above (RH from dew point, pressure moved to venue
                      elevation, air density).

Usage:
  python 08_weather_minute.py            fetch anything not yet cached (polite, sequential), then build
  python 08_weather_minute.py --offline  build from the cache only; fails if anything is missing

Raw downloads go to data/career/raw/weather/{iem-asos1min,iem-asos-metar,open-meteo-minutely15}/ with a
manifest (URL, retrieval time, sha256). The build verifies every hash. It writes
work/weather_minute.csv.gz (git-ignored), output/weather_minute_sessions.csv and
output/weather_minute_checks.json. Re-running from cache is offline and byte-identical.
Needs the timing archive for the trackside tier; reads it read-only. Set BRYCECAST_DUMP_FORCING to a
path to also pickle the per-weekend model forcing (used for the calibration exploration).
"""
import argparse
import datetime as dt
import gzip
import hashlib
import io
import json
import math
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
from scipy.linalg import solve_banded

ROOT = pathlib.Path(__file__).resolve().parents[3]
LANE = pathlib.Path(__file__).resolve().parents[1]
WORK = LANE / "work"
OUT = LANE / "output"
RAW = ROOT / "data/career/raw/weather"
IEM_DIR = RAW / "iem-asos1min"
METAR_DIR = RAW / "iem-asos-metar"
OM_DIR = RAW / "open-meteo-minutely15"
LAKE = pathlib.Path(os.environ.get("BRYCECAST_LAKE_DATA_ROOT") or pathlib.Path.home() / ".brycecast/data-lake")

UA = "BryceCast weather backfill (https://github.com/riddlejack/brycecast; one-off historical research)"
SLEEP_S = 1.5
IEM_VARS = ["tmpf", "dwpf", "sknt", "drct", "gust_drct", "gust_sknt", "vis1_coeff", "vis1_nd", "vis2_coeff",
            "vis2_nd", "vis3_coeff", "vis3_nd", "ptype", "precip", "pres1", "pres2", "pres3"]
OM_M15 = ["temperature_2m", "relative_humidity_2m", "dew_point_2m", "precipitation", "rain",
          "shortwave_radiation", "direct_radiation", "diffuse_radiation", "direct_normal_irradiance",
          "terrestrial_radiation", "wind_speed_10m", "wind_direction_10m", "wind_gusts_10m"]
OM_H = ["cloud_cover", "cloud_cover_low", "surface_pressure", "pressure_msl", "shortwave_radiation"]
OM_MODEL = "gfs_hrrr"

SECOND_STATION_MAX_KM = 60.0
REPRESENTATIVE_KM, REPRESENTATIVE_DZ_M = 20.0, 100.0  # airport drives the track model only inside these
EXACT_BEFORE_MIN, EXACT_AFTER_MIN = 60, 180
DAYTIME = (7, 19)  # local hours bounding the "whole daytime" window for date-only sessions
DEFAULT_DURATION_MIN = {"practice": 50, "qualifying": 25, "race": 60}
STALE_RUN_MIN = 30  # identical trackside readings for this many consecutive minutes = held value

# ------------------------------------------------------------------ physical constants
SIGMA = 5.670374419e-8
KELVIN = 273.15
INHG_HPA = 33.8639
KT_KPH = 1.852
RD, RV, G0 = 287.05, 461.5, 9.80665

# Asphalt surface energy balance parameters. Chosen inside the ranges used in the pavement
# temperature literature (Barber 1957; Solaimanian & Kennedy 1993; Hermansson 2000, 2004;
# Gui et al. 2007; Qin & Hiller 2014); not fitted to the validation data. See WEATHER_MINUTE.md.
MODEL = dict(albedo=0.10, emissivity=0.93, k=1.3, rho=2300.0, c=900.0, depth=1.0, dz=0.01, dt=60.0,
             wind_ref_height=2.0, spinup_days=2)
# The one empirical choice: the timing feed's sensors behave like the model 1 cm below the skin
# (damped and lagged). Chosen among 0/1/2/3 cm on 2024 sessions only; 2025 held out. See checks.
MODEL_OUTPUT_DEPTHS_CM = (0, 1, 2, 3)
SENSOR_EQUIVALENT_DEPTH_CM = 1

pd.set_option("future.no_silent_downcasting", True)


# ================================================================== small helpers
def rel(p):
    return str(pathlib.Path(p).resolve().relative_to(ROOT))


def sha256(b):
    return hashlib.sha256(b).hexdigest()


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def f_to_c(f):
    return (f - 32.0) / 1.8


def sat_vp_hpa(tc):
    """Saturation vapour pressure over water (Magnus form, Alduchov & Eskridge 1996)."""
    return 6.1094 * np.exp(17.625 * tc / (tc + 243.04))


def rh_from_dew(tc, tdc):
    return np.clip(100.0 * sat_vp_hpa(tdc) / sat_vp_hpa(tc), 0, 100)


def dew_from_rh(tc, rh):
    rh = np.clip(rh, 1e-3, 100)
    g = np.log(rh / 100.0) + 17.625 * tc / (243.04 + tc)
    return 243.04 * g / (17.625 - g)


def local_to_utc(naive_local, tz):
    s = pd.Series(pd.to_datetime(naive_local))
    return s.dt.tz_localize(tz, ambiguous="NaT", nonexistent="NaT").dt.tz_convert("UTC").dt.tz_localize(None)


def utc_to_local(naive_utc, tz):
    s = pd.Series(pd.to_datetime(naive_utc))
    return s.dt.tz_localize("UTC").dt.tz_convert(tz).dt.tz_localize(None)


def circ_mean_deg(deg, weight=None):
    d = np.asarray(deg, float)
    w = np.ones_like(d) if weight is None else np.asarray(weight, float)
    ok = np.isfinite(d) & np.isfinite(w)
    if not ok.any():
        return np.nan
    s = np.sum(w[ok] * np.sin(np.radians(d[ok])))
    c = np.sum(w[ok] * np.cos(np.radians(d[ok])))
    if abs(s) < 1e-9 and abs(c) < 1e-9:
        return np.nan
    return float(np.degrees(np.arctan2(s, c)) % 360)


def circ_diff(a, b):
    return (np.asarray(a, float) - np.asarray(b, float) + 180.0) % 360.0 - 180.0


def err_stats(pred, obs):
    pred, obs = np.asarray(pred, float), np.asarray(obs, float)
    ok = np.isfinite(pred) & np.isfinite(obs)
    if ok.sum() == 0:
        return {"n": 0}
    d = pred[ok] - obs[ok]
    out = {"n": int(ok.sum()), "bias": round(float(d.mean()), 2), "mae": round(float(np.abs(d).mean()), 2),
           "rmse": round(float(np.sqrt((d ** 2).mean())), 2)}
    if ok.sum() > 2 and np.std(pred[ok]) > 0 and np.std(obs[ok]) > 0:
        out["r"] = round(float(np.corrcoef(pred[ok], obs[ok])[0, 1]), 3)
    out["p95AbsErr"] = round(float(np.percentile(np.abs(d), 95)), 2)
    return out


# ================================================================== fetch layer
class Cache:
    """Polite cached GETs: sequential, a sleep between requests, never the same URL twice."""

    def __init__(self, base, offline):
        self.base = base
        self.offline = offline
        self.mpath = base / "manifest.json"
        self.manifest = json.loads(self.mpath.read_text()) if self.mpath.exists() else {"schema": "brycecast-weather-raw-manifest.v1", "files": {}}
        self.fetched = 0
        self.hits = 0

    def get(self, url, path):
        key = rel(path)
        entry = self.manifest["files"].get(key)
        if path.exists():
            body = path.read_bytes()
            if entry is None:
                raise SystemExit(f"cached file without manifest entry: {key}")
            if sha256(body) != entry["sha256"]:
                raise SystemExit(f"sha256 mismatch for {key}; refusing to use a modified raw file")
            if entry["url"] != url:
                raise SystemExit(f"cached file {key} was fetched from a different URL")
            self.hits += 1
            return body
        if self.offline:
            raise SystemExit(f"--offline but not cached: {key}")
        body = None
        for attempt in range(4):
            time.sleep(SLEEP_S * (1 + 10 * attempt))
            try:
                req = urllib.request.Request(url, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=300) as r:
                    status, body = r.status, r.read()
                break
            except urllib.error.HTTPError as e:
                if e.code in (429, 500, 502, 503, 504) and attempt < 3:
                    print(f"  HTTP {e.code}; backing off", file=sys.stderr)
                    continue
                raise
            except (urllib.error.URLError, TimeoutError) as e:
                if attempt < 3:
                    print(f"  {e}; retrying", file=sys.stderr)
                    continue
                raise
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
        self.manifest["files"][key] = {"url": url, "retrievedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                       "sha256": sha256(body), "bytes": len(body), "httpStatus": status}
        self.mpath.write_text(json.dumps(self.manifest, indent=1, sort_keys=True) + "\n")
        self.fetched += 1
        print(f"  fetched {key} ({len(body):,} B)", file=sys.stderr)
        return body


# ================================================================== canonical sessions
def load_sessions():
    d = json.loads((ROOT / "data/career/career.dataset.json").read_text())
    ev = {e["id"]: e for e in d["events"]}
    tr = {t["id"]: t for t in d["tracks"]}
    rows = []
    for s in d["sessions"]:
        if not s["id"].startswith("session_indy_nxt"):
            continue
        e = ev[s["eventId"]]
        t = tr[e["trackId"]]
        exact = s.get("timePrecision") == "local_datetime"
        start = s.get("actualStart") or s.get("scheduledStart")
        if exact:
            start_local = pd.Timestamp(start)
            date_local = start_local.normalize()
        else:
            start_local = pd.NaT
            date_local = pd.Timestamp(dt.datetime.strptime(start, "%m/%d/%Y"))
        rows.append(dict(sessionId=s["id"], eventId=e["id"], eventName=e["name"], year=e["seasonYear"],
                         trackId=t["id"], track=t["name"], lat=t["latitude"], lon=t["longitude"], tz=t["timezone"],
                         sessionType=s["sessionType"], sessionName=s["sessionName"],
                         timePrecision=s.get("timePrecision") or "date_only", startLocal=start_local,
                         scheduledEndLocal=pd.Timestamp(s["scheduledEnd"]) if s.get("scheduledEnd") else pd.NaT,
                         dateLocal=date_local))
    S = pd.DataFrame(rows).sort_values(["trackId", "dateLocal", "startLocal", "sessionId"]).reset_index(drop=True)
    om_hourly = {w["sessionId"]: w for w in d["weatherObservations"]
                 if w.get("sessionId", "").startswith("session_indy_nxt") and w["source"].startswith("Open-Meteo")}
    return S, om_hourly


def venue_spans(S):
    """Cluster each venue's session dates into weekend spans (gap <= 3 days)."""
    spans = []
    for tid, g in S.groupby("trackId"):
        dates = sorted(set(g.dateLocal))
        cur = [dates[0], dates[0]]
        for d in dates[1:]:
            if (d - cur[1]).days <= 3:
                cur[1] = d
            else:
                spans.append((tid, cur[0], cur[1]))
                cur = [d, d]
        spans.append((tid, cur[0], cur[1]))
    out = []
    for tid, d0, d1 in spans:
        v = S[S.trackId == tid].iloc[0]
        f0 = d0 - pd.Timedelta(days=MODEL["spinup_days"])
        f1 = d1 + pd.Timedelta(days=1)
        u0, u1 = local_to_utc([f0, f1], v.tz)
        out.append(dict(trackId=tid, tz=v.tz, lat=v.lat, lon=v.lon, firstSessionDate=d0, lastSessionDate=d1,
                        fetchStartLocal=f0, fetchEndLocal=f1, fetchStartUtc=u0, fetchEndUtc=u1))
    return pd.DataFrame(out).sort_values(["trackId", "firstSessionDate"]).reset_index(drop=True)


# ================================================================== ASOS (IEM) and Open-Meteo
def choose_stations(geo, venues):
    feats = geo["features"]
    out = {}
    for tid, v in venues.items():
        cands = []
        for f in feats:
            lon, lat = f["geometry"]["coordinates"]
            cands.append((haversine_km(v["lat"], v["lon"], lat, lon), f["id"], f["properties"].get("sname"),
                          f["properties"].get("elevation"), lat, lon, f["properties"].get("network")))
        cands.sort()
        pick = [cands[0]] + [c for c in cands[1:2] if c[0] <= SECOND_STATION_MAX_KM]
        out[tid] = [dict(station=c[1], name=c[2], elevationM=c[3], lat=c[4], lon=c[5], network=c[6], distanceKm=round(c[0], 1))
                    for c in pick]
    return out


def iem_url(station, u0, u1):
    q = [("station", station), ("vars", ",".join(IEM_VARS)), ("sts", u0.strftime("%Y-%m-%dT%H:%MZ")),
         ("ets", u1.strftime("%Y-%m-%dT%H:%MZ")), ("sample", "1min"), ("what", "download"), ("tz", "UTC"),
         ("delim", "comma"), ("gis", "yes")]
    return "https://mesonet.agron.iastate.edu/cgi-bin/request/asos1min.py?" + urllib.parse.urlencode(q)


def om_url(lat, lon, d0, d1):
    q = [("latitude", f"{lat:.4f}"), ("longitude", f"{lon:.4f}"), ("start_date", d0.strftime("%Y-%m-%d")),
         ("end_date", d1.strftime("%Y-%m-%d")), ("minutely_15", ",".join(OM_M15)), ("hourly", ",".join(OM_H)),
         ("models", OM_MODEL), ("timezone", "GMT"), ("wind_speed_unit", "kmh"), ("temperature_unit", "celsius"),
         ("precipitation_unit", "mm")]
    return "https://historical-forecast-api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q)


AIRPORT_COLS = ["airTempC", "dewPointC", "windKph", "windDirDeg", "gustKph", "precipMm", "precipType",
                "vis1Coeff", "stationPressureHpa"]


def metar_url(station, u0, u1):
    q = [("station", station), ("data", "all"), ("sts", u0.strftime("%Y-%m-%dT%H:%MZ")),
         ("ets", u1.strftime("%Y-%m-%dT%H:%MZ")), ("tz", "UTC"), ("format", "onlycomma"), ("latlon", "yes"),
         ("elev", "yes"), ("missing", "M"), ("trace", "T"), ("direct", "no"), ("report_type", "1,3,4")]
    return "https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?" + urllib.parse.urlencode(q)


def parse_metar(body, elev_m):
    """IEM METAR archive: MADIS 5-minute HFMETAR plus routine and special reports.
    Temperature and dew point come from the METAR remark T-group (0.1 C) when present."""
    df = pd.read_csv(io.BytesIO(body), na_values=["M"], keep_default_na=False, low_memory=False)
    if df.empty:
        return pd.DataFrame(columns=["airTempC", "dewPointC", "windKph", "windDirDeg", "gustKph", "stationPressureHpa", "wx"])
    out = pd.DataFrame({"utc": pd.to_datetime(df["valid"])})
    tg = df["metar"].astype(str).str.extract(r"\sT([01])(\d{3})([01])(\d{3})")
    t_t = np.where(tg[0] == "1", -1, 1) * pd.to_numeric(tg[1], errors="coerce") / 10.0
    t_d = np.where(tg[2] == "1", -1, 1) * pd.to_numeric(tg[3], errors="coerce") / 10.0
    num = lambda c: pd.to_numeric(df[c], errors="coerce")
    out["airTempC"] = pd.Series(t_t).fillna(f_to_c(num("tmpf"))).to_numpy()
    out["dewPointC"] = pd.Series(t_d).fillna(f_to_c(num("dwpf"))).to_numpy()
    out["windKph"] = num("sknt") * KT_KPH
    out["windDirDeg"] = num("drct")
    out["gustKph"] = num("gust") * KT_KPH
    # altimeter setting back to station pressure (inverse of the standard altimeter equation)
    out["stationPressureHpa"] = num("alti") * INHG_HPA * ((288.0 - 0.0065 * elev_m) / 288.0) ** 5.2561
    out["wx"] = df["wxcodes"].astype(str).replace("M", "")
    out.loc[~out.airTempC.between(-45, 50), "airTempC"] = np.nan
    out.loc[out.dewPointC > out.airTempC + 0.6, "dewPointC"] = np.nan
    out = out.dropna(subset=["utc"]).sort_values("utc")
    # keep the most complete report when two share a minute
    out["_n"] = out[["airTempC", "windKph", "stationPressureHpa"]].notna().sum(axis=1)
    out = out.sort_values(["utc", "_n"], ascending=[True, False]).drop_duplicates("utc").drop(columns="_n")
    return out.set_index("utc")


def metar_to_minutes(mt, idx, max_gap_min=20):
    """Temperature, dew point and pressure interpolated between reports no more than max_gap_min
    apart; wind, gust and present weather held from the nearest report within 5 minutes."""
    out = pd.DataFrame(index=idx, columns=AIRPORT_COLS, dtype=object)
    for c in AIRPORT_COLS:
        out[c] = np.nan
    if mt.empty:
        return out
    for c in ["airTempC", "dewPointC", "stationPressureHpa"]:
        s = mt[c].dropna()
        if s.empty:
            continue
        allidx = idx.union(s.index)
        v = s.reindex(allidx).interpolate("time", limit_area="inside")
        t = pd.Series(s.index, index=s.index)
        prev_t = t.reindex(allidx).ffill()
        next_t = t.reindex(allidx).bfill()
        gap = (next_t - prev_t).dt.total_seconds() / 60
        v[(gap > max_gap_min) | gap.isna()] = np.nan
        v.loc[s.index] = s.to_numpy()  # exact report minutes always kept
        out[c] = v.reindex(idx).astype(float)
    near = mt.reindex(idx, method="nearest", tolerance=pd.Timedelta(minutes=5))
    for c in ["windKph", "windDirDeg", "gustKph"]:
        out[c] = near[c].astype(float)
    wx = near["wx"].fillna("")
    out["precipType"] = wx.where(wx.str.contains(r"RA|DZ|SN|TS|UP|PL|GR|GS", regex=True), "")
    return out


def parse_iem(body):
    df = pd.read_csv(io.BytesIO(body), na_values=["M", ""], keep_default_na=True, low_memory=False)
    if df.empty:
        return pd.DataFrame(columns=AIRPORT_COLS, index=pd.DatetimeIndex([], name="utc"))
    df["utc"] = pd.to_datetime(df["valid(UTC)"])
    num = lambda c: pd.to_numeric(df[c], errors="coerce")
    out = pd.DataFrame({"utc": df["utc"]})
    out["airTempC"] = f_to_c(num("tmpf"))
    out["dewPointC"] = f_to_c(num("dwpf"))
    out["windKph"] = num("sknt") * KT_KPH
    out["windDirDeg"] = num("drct")
    out["gustKph"] = num("gust_sknt") * KT_KPH
    out["gustDirDeg"] = num("gust_drct")
    out["precipMm"] = num("precip") * 25.4
    out["precipType"] = df["ptype"].astype("string")
    out["vis1Coeff"] = num("vis1_coeff")
    p = pd.concat([num("pres1"), num("pres2"), num("pres3")], axis=1) * INHG_HPA
    out["stationPressureHpa"] = p.median(axis=1, skipna=True)
    # range / consistency QC (values outside physical bounds are set missing, not clipped)
    out.loc[~out.airTempC.between(-45, 50), "airTempC"] = np.nan
    out.loc[~out.dewPointC.between(-60, 35) | (out.dewPointC > out.airTempC + 0.6), "dewPointC"] = np.nan
    out.loc[~out.windKph.between(0, 200), "windKph"] = np.nan
    out.loc[~out.gustKph.between(0, 250), "gustKph"] = np.nan
    out.loc[~out.windDirDeg.between(0, 360), "windDirDeg"] = np.nan
    out.loc[~out.stationPressureHpa.between(700, 1100), "stationPressureHpa"] = np.nan
    out.loc[~out.precipMm.between(0, 50), "precipMm"] = np.nan
    out = out.dropna(subset=["utc"]).drop_duplicates("utc", keep="first").set_index("utc").sort_index()
    return out


def parse_om(body):
    j = json.loads(body)
    m = j["minutely_15"]
    q = pd.DataFrame({k: m[k] for k in m if k != "time"}, index=pd.to_datetime(m["time"])).astype(float)
    h = j["hourly"]
    hh = pd.DataFrame({k: h[k] for k in h if k != "time"}, index=pd.to_datetime(h["time"])).astype(float)
    return q, hh, j.get("elevation")


def om_to_minutes(q, hh, idx):
    """15-minute HRRR to a minute grid. Instantaneous fields are linearly interpolated.
    Radiation fields (means over the preceding 15 min) are placed at their interval centre
    and interpolated; precipitation sums are spread evenly over their 15 minutes."""
    out = pd.DataFrame(index=idx)
    inst = {"temperature_2m": "omAirTempC", "relative_humidity_2m": "omRhPct", "dew_point_2m": "omDewPointC",
            "wind_speed_10m": "omWindKph", "wind_gusts_10m": "omGustKph"}
    allidx = idx.union(q.index)
    for k, name in inst.items():
        out[name] = q[k].reindex(allidx).interpolate("time", limit_area="inside").reindex(idx)
    # wind direction: interpolate vector components
    u = -np.sin(np.radians(q.wind_direction_10m)) * q.wind_speed_10m
    v = -np.cos(np.radians(q.wind_direction_10m)) * q.wind_speed_10m
    ui = u.reindex(allidx).interpolate("time", limit_area="inside").reindex(idx)
    vi = v.reindex(allidx).interpolate("time", limit_area="inside").reindex(idx)
    out["omWindDirDeg"] = (np.degrees(np.arctan2(-ui, -vi)) % 360).where(np.hypot(ui, vi) > 0.1)
    rad = {"shortwave_radiation": "swRadWm2", "direct_radiation": "directRadWm2", "diffuse_radiation": "diffuseRadWm2",
           "direct_normal_irradiance": "dniWm2", "terrestrial_radiation": "toaRadWm2"}
    qc = q.copy()
    qc.index = qc.index - pd.Timedelta(minutes=7.5)
    allc = idx.union(qc.index)
    for k, name in rad.items():
        if k in qc:
            out[name] = qc[k].reindex(allc).interpolate("time", limit_area="inside").reindex(idx).clip(lower=0)
    # precipitation: value at t covers (t-15min, t]
    p = q["precipitation"].copy()
    pm = pd.Series(np.nan, index=idx)
    for t, val in p.items():
        if np.isfinite(val):
            sl = (idx > t - pd.Timedelta(minutes=15)) & (idx <= t)
            pm[sl] = val / 15.0
    out["omPrecipMm"] = pm
    allh = idx.union(hh.index)
    for k, name in [("cloud_cover", "omCloudCoverPct"), ("cloud_cover_low", "omCloudLowPct")]:
        out[name] = hh[k].reindex(allh).interpolate("time", limit_area="inside").reindex(idx)
    return out


# ================================================================== RaceTools trackside weather
RT_NAME_RE = re.compile(r"^(.*?)\(([^)]*)\)-(.*?)_\(([A-Za-z0-9-]+)\.([A-Za-z])\)_(\d{4}-\d{2}-\d{2})\.zip$")
SEP = b"\xa6"
VENUE_KEYS = [  # (substring in RaceTools venue / Timing71 description, trackId)
    ("st petersburg", "track_streets_of_st_petersburg"), ("st. petersburg", "track_streets_of_st_petersburg"),
    ("barber", "track_barber_motorsports_park"), ("alabama", "track_barber_motorsports_park"),
    ("indianapolis", "track_indianapolis_motor_speedway_road_course"),
    ("detroit", "track_streets_of_detroit"), ("road america", "track_road_america"),
    ("laguna", "track_weathertech_raceway_laguna_seca"), ("monterey", "track_weathertech_raceway_laguna_seca"),
    ("mid-ohio", "track_mid_ohio_sports_car_course"), ("mid ohio", "track_mid_ohio_sports_car_course"),
    ("iowa", "track_iowa_speedway"), ("world wide technology", "track_world_wide_technology_raceway"),
    ("wwt", "track_world_wide_technology_raceway"), ("gateway", "track_world_wide_technology_raceway"),
    ("portland", "track_portland_international_raceway"), ("milwaukee", "track_the_milwaukee_mile"),
    ("nashville superspeedway", "track_nashville_superspeedway"), ("music city", "track_nashville_superspeedway"),
    ("arlington", "track_streets_of_arlington"),
]


def venue_of(text):
    t = text.lower()
    for k, tid in VENUE_KEYS:
        if k in t:
            return tid
    return None


def rt_header_time(header):
    m = re.search(r"@(\d{1,2})/(\d{1,2})/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) ([AP]M)", header)
    if m:
        mo, d, y, hh, mi, ss, ap = m.groups()
        hh = int(hh) % 12 + (12 if ap == "PM" else 0)
        return dt.datetime(int(y), int(mo), int(d), hh, int(mi), int(ss))
    m = re.search(r"@(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})", header)
    if m:
        return dt.datetime(*map(int, m.groups()))
    return None


def parse_rt_log(raw):
    lines = raw.split(b"\n")
    header = lines[0].decode("latin1", "replace").strip()
    H0 = rt_header_time(header)  # capture PC clock (not always track-local); used only to date records
    H = H0
    hb, recs = [], []
    epoch = dt.datetime(1970, 1, 1)
    for ln in lines:
        if ln.startswith(b"$H"):
            f = ln.rstrip(b"\r").split(SEP)
            try:
                h = epoch + dt.timedelta(seconds=int(f[5], 16))
            except (IndexError, ValueError, OverflowError):
                continue
            # heartbeats occasionally carry epoch 0 or a clock in another zone; keep plausible ones
            if 2015 <= h.year <= 2035 and (H0 is None or abs((h - H0).total_seconds()) < 3 * 86400):
                H = h
                hb.append(h)
        elif ln.startswith(b"$W") and H is not None:
            f = ln.rstrip(b"\r").decode("latin1").split("\xa6")
            try:
                tod = int(f[4], 16) / 1e4
                n = int(f[10], 16)
                sens = {f[11 + 2 * i]: int(f[12 + 2 * i], 16) / 100.0 for i in range(n)}
                tail = [int(x, 16) for x in f[11 + 2 * n:] if x]
                rec = dict(airF=int(f[5], 16), rh=int(f[6], 16), baro=int(f[7], 16) / 100.0, ws=int(f[8], 16),
                           wdRaw=int(f[9], 16), sens=sens, hiF=tail[0] if len(tail) > 0 else np.nan,
                           dpF=tail[1] if len(tail) > 1 else np.nan)
            except (IndexError, ValueError):
                continue
            t = dt.datetime.combine(H.date(), dt.time()) + dt.timedelta(seconds=tod)
            diff = (t - H).total_seconds()
            if diff > 43200:
                t -= dt.timedelta(days=1)
            elif diff < -43200:
                t += dt.timedelta(days=1)
            rec["local"] = t.replace(second=0, microsecond=0)
            recs.append(rec)
    return header, hb, recs


def mark_stale(recs):
    """Held values: the feed repeats the last reading when the station or a sensor drops out.
    A run of STALE_RUN_MIN identical minutes is treated as held, for the station tuple
    (air, RH, pressure, wind) and for each sensor separately."""
    recs = sorted(recs, key=lambda r: r["local"])
    n = len(recs)
    key = [(r["airF"], r["rh"], r["baro"], r["ws"], r["wdRaw"]) for r in recs]
    stale = np.zeros(n, bool)
    i = 0
    while i < n:
        j = i
        while j + 1 < n and key[j + 1] == key[i]:
            j += 1
        if j - i + 1 >= STALE_RUN_MIN:
            stale[i:j + 1] = True
        i = j + 1
    for k, r in enumerate(recs):
        r["stationStale"] = bool(stale[k])
        r["sensStale"] = set()
    names = sorted({s for r in recs for s in r["sens"]})
    for nm in names:
        vals = [r["sens"].get(nm) for r in recs]
        i = 0
        while i < n:
            if vals[i] is None:
                i += 1
                continue
            j = i
            while j + 1 < n and vals[j + 1] == vals[i]:
                j += 1
            if j - i + 1 >= STALE_RUN_MIN:
                for k in range(i, j + 1):
                    recs[k]["sensStale"].add(nm)
            i = j + 1
    return recs


def iter_racetools():
    root = LAKE / "raw/views/racetools"
    for ann in sorted((root / "annual").glob("IndyCar_202[4-9]*.zip")):
        with zipfile.ZipFile(ann) as z:
            for n in sorted(z.namelist()):
                if n.endswith(".zip"):
                    yield f"racetools/annual/{ann.name}!{n}", n.rsplit("/", 1)[-1], z.read(n)
    for p in sorted((root / "sessions").rglob("*.zip")):
        yield "racetools/" + str(p.relative_to(root)), p.name, p.read_bytes()


def load_racetools(spans):
    """All $W minutes at INDY NXT venues inside the fetch spans, plus per-log capture spans."""
    want = {}
    for sp in spans.itertuples():
        want.setdefault(sp.trackId, []).append((sp.fetchStartLocal, sp.fetchEndLocal))
    rows, logs = [], []
    for src, name, blob in iter_racetools():
        m = RT_NAME_RE.match(name)
        if not m:
            continue
        evname, venue, label, code, ser, fdate = m.groups()
        tid = venue_of(venue) or venue_of(evname)
        if tid is None or tid not in want:
            continue
        try:
            with zipfile.ZipFile(io.BytesIO(blob)) as z:
                raw = b"".join(z.read(n) for n in sorted(z.namelist()) if n.endswith(".log"))
        except zipfile.BadZipFile:
            continue
        header, hb, recs = parse_rt_log(raw)
        inter = "Log Intersession" in header
        # capture span on the weather record's own clock (track-local); heartbeats only as fallback,
        # because some logs carry heartbeats on a different clock (e.g. Nashville 2025 Practice: +6 h)
        if recs:
            span0, span1 = min(r["local"] for r in recs), max(r["local"] for r in recs)
        elif hb:
            span0, span1 = min(hb), max(hb)
        else:
            span0 = span1 = None
        logs.append(dict(source=src, file=name, trackId=tid, series={"L": "INDY_NXT", "I": "INDYCAR"}.get(ser, ser),
                         label=label.strip(), code=code, fileDate=fdate, intersession=inter,
                         spanStartLocal=pd.Timestamp(span0) if span0 else pd.NaT,
                         spanEndLocal=pd.Timestamp(span1) if span1 else pd.NaT, weatherRecords=len(recs)))
        if not recs:
            continue
        recs = mark_stale(recs)
        for r in recs:
            t = pd.Timestamp(r["local"])
            if not any(a <= t < b for a, b in want[tid]):
                continue
            live = {k: v for k, v in r["sens"].items() if k not in r["sensStale"] and 0.0 < v < 80.0}
            rows.append(dict(trackId=tid, local=t, source=src, intersession=inter, stationStale=r["stationStale"],
                             airF=r["airF"], rh=r["rh"], baroInHg=r["baro"], wsRaw=r["ws"], wdRaw=r["wdRaw"],
                             hiF=r["hiF"], dpF=r["dpF"], nSensors=len(r["sens"]), nLive=len(live),
                             sensors=";".join(f"{k}:{v:.1f}" for k, v in sorted(r["sens"].items())),
                             liveSensors=";".join(f"{k}:{v:.1f}" for k, v in sorted(live.items())),
                             trackMed=float(np.median(list(live.values()))) if live else np.nan,
                             trackMin=min(live.values()) if live else np.nan,
                             trackMax=max(live.values()) if live else np.nan))
    R = pd.DataFrame(rows)
    L = pd.DataFrame(logs)
    if R.empty:
        return R, L
    # one record per venue-minute: prefer a live station tuple, then the most live sensors,
    # then a session log over an intersession sweep, then a stable file order.
    R = R.sort_values(["trackId", "local", "stationStale", "nLive", "intersession", "source"],
                      ascending=[True, True, True, False, True, True])
    R = R.drop_duplicates(["trackId", "local"], keep="first").reset_index(drop=True)
    return R, L


def load_timing71(S):
    """Capture spans from Timing71 INDY NXT replays (manifest start, last frame)."""
    root = LAKE / "raw/views/timing71"
    by_date = {}
    for r in S.itertuples():
        by_date.setdefault(r.dateLocal.date(), set()).add((r.trackId, r.tz))
    out = []
    for p in sorted(root.glob("*/replays/*.zip")):
        nm = p.stem
        if "NXT" not in nm.upper().replace(" ", ""):
            continue
        try:
            with zipfile.ZipFile(p) as z:
                man = json.loads(z.read("manifest.json"))
                frames = [int(m.group(1)) for n in z.namelist() if (m := re.match(r"^0*(\d+)[a-z]?\.json$", n))]
        except (zipfile.BadZipFile, KeyError, json.JSONDecodeError):
            continue
        if not frames:
            continue
        u0 = pd.Timestamp(man["startTime"], unit="s")
        u1 = pd.Timestamp(max(frames), unit="s")
        desc = man.get("description") or nm
        lab = re.search(r" - ((?:Practice|Qualif|Race|Warm|Test).*)$", desc)
        label = lab.group(1) if lab else desc
        cands = []
        for dd in (u0.date() - dt.timedelta(days=1), u0.date()):
            for tid, tz in by_date.get(dd, ()):
                loc = utc_to_local([u0, u1], tz)
                if loc.iloc[0].date() == dd:
                    cands.append((tid, tz, loc))
        vt = venue_of(desc)
        if vt:
            cands = [c for c in cands if c[0] == vt] or cands
        if len({c[0] for c in cands}) != 1:
            continue
        tid, tz, loc = cands[0]
        out.append(dict(source="timing71/" + str(p.relative_to(root)), trackId=tid, label=label,
                        spanStartLocal=loc.iloc[0].floor("min"), spanEndLocal=loc.iloc[1].ceil("min")))
    return pd.DataFrame(out)


# ================================================================== session windows
def label_kind(label):
    l = label.lower()
    if "qual" in l:
        return "qualifying"
    if "race" in l:
        return "race"
    if "practice" in l or "warm" in l:
        return "practice"
    return "other"


def resolve_windows(S, RTL, T71):
    caps = []
    if not RTL.empty:
        x = RTL[(RTL.series == "INDY_NXT") & ~RTL.intersession & RTL.spanStartLocal.notna()].copy()
        x["capture"] = "racetools"
        caps.append(x[["trackId", "label", "spanStartLocal", "spanEndLocal", "capture", "source"]])
    if not T71.empty:
        y = T71.copy()
        y["capture"] = "timing71"
        caps.append(y[["trackId", "label", "spanStartLocal", "spanEndLocal", "capture", "source"]])
    C = pd.concat(caps, ignore_index=True)
    C["kind"] = C.label.map(label_kind)
    C["date"] = C.spanStartLocal.dt.normalize()
    C["dur"] = (C.spanEndLocal - C.spanStartLocal).dt.total_seconds() / 60
    C = C[(C.dur >= 5) & (C.dur <= 240)]
    out = []
    for r in S.itertuples():
        same = C[(C.trackId == r.trackId) & (C.date == r.dateLocal)]
        start, end, ssrc, esrc, csrc = r.startLocal, pd.NaT, "", "", ""
        if r.timePrecision == "local_datetime":
            ssrc = "dataset_start"
            near, conflict = None, None
            for cap in ("racetools", "timing71"):
                c = same[(same.capture == cap) & (same.spanStartLocal >= start - pd.Timedelta(minutes=30))
                         & (same.spanStartLocal <= start + pd.Timedelta(minutes=45))]
                c = c[c.spanEndLocal > start + pd.Timedelta(minutes=10)]
                if len(c):
                    near = (cap, c.iloc[(c.spanStartLocal - start).abs().argsort()].iloc[0])
                    break
            if near is None:
                # the only same-kind INDY NXT capture that day starts far from the dataset time: the
                # capture is the recorded running, so it wins (WWTR 2025 Saturday is the known case)
                c = same[(same.capture == "racetools") & (same.kind == r.sessionType)]
                if len(c) == 1 and abs((c.spanStartLocal.iloc[0] - start).total_seconds()) <= 150 * 60:
                    conflict = c.iloc[0]
            if conflict is not None:
                start, end = conflict.spanStartLocal, conflict.spanEndLocal
                ssrc = esrc = "racetools_capture_span_overrides_dataset_start"
                csrc = conflict.source
            elif pd.notna(r.scheduledEndLocal) and r.scheduledEndLocal > start:
                end, esrc = r.scheduledEndLocal, "dataset_scheduled_end"
            elif near is not None:
                end, esrc, csrc = near[1].spanEndLocal, f"{near[0]}_capture_end", near[1].source
            else:
                end, esrc = start + pd.Timedelta(minutes=DEFAULT_DURATION_MIN.get(r.sessionType, 45)), "default_duration"
        else:
            grp = re.search(r"group\s*(\d)", r.sessionName.lower())
            for cap in ("racetools", "timing71"):
                c = same[(same.capture == cap) & (same.kind == r.sessionType)]
                if cap == "racetools" and grp:
                    cg = c[c.label.str.lower().str.contains(rf"group\s*{grp.group(1)}\b", regex=True)]
                    if len(cg):
                        c = cg
                if len(c):
                    start, end = c.spanStartLocal.min(), c.spanEndLocal.max()
                    block = cap == "timing71" or (grp is None and len(c) > 1) or (grp is not None and not c.label.str.lower().str.contains("group").any())
                    ssrc = esrc = f"{cap}_capture_span" + ("_qualifying_block" if block else "")
                    csrc = ";".join(sorted(c.source))
                    break
            if pd.isna(start):
                start = r.dateLocal + pd.Timedelta(hours=DAYTIME[0])
                end = r.dateLocal + pd.Timedelta(hours=DAYTIME[1])
                ssrc = esrc = "date_only_daytime"
        out.append(dict(sessionId=r.sessionId, windowStartLocal=start, windowEndLocal=end, windowStartSource=ssrc,
                        windowEndSource=esrc, windowCapture=csrc))
    W = pd.DataFrame(out)
    S = S.merge(W, on="sessionId")
    # a "Combined" qualifying classification is not an on-track session: its window is the union
    # of its group sessions (the 2026 schedule feed gives it a 5-minute placeholder slot)
    for i, r in S[S.sessionName.str.lower().str.startswith("combined")].iterrows():
        race = re.search(r"race\s*(\d)", r.sessionName.lower())
        sib = S[(S.eventId == r.eventId) & (S.sessionType == "qualifying") & S.sessionName.str.lower().str.contains("group")
                & (S.dateLocal == r.dateLocal)]
        if race:
            sib = sib[sib.sessionName.str.lower().str.contains(rf"race\s*{race.group(1)}\b", regex=True)]
        if len(sib):
            S.loc[i, ["windowStartLocal", "windowEndLocal"]] = [sib.windowStartLocal.min(), sib.windowEndLocal.max()]
            S.loc[i, ["windowStartSource", "windowEndSource"]] = "union_of_group_windows"
            S.loc[i, "windowCapture"] = ";".join(sorted(set(";".join(sib.windowCapture).split(";")) - {""}))
    return S, C


# ================================================================== track-surface model
def vehrencamp_h(ts_k, ta_k, u):
    """Convective coefficient (W m-2 K-1), forced + free convection. Vehrencamp (1953), the form
    used for pavements by Solaimanian & Kennedy (1993) and Gui et al. (2007)."""
    tm = 0.5 * (ts_k + ta_k)
    return 698.24 * (0.00144 * tm ** 0.3 * max(u, 0.0) ** 0.7 + 0.00097 * abs(ts_k - ta_k) ** 0.3)


def sky_emissivity(ta_c, td_c, cloud_frac):
    """Clear sky: Brutsaert (1975), e in hPa, T in K. All sky: Crawford & Duchon (1999) form,
    eps = c + (1 - c) eps_clear, with c taken from HRRR total cloud cover."""
    e = sat_vp_hpa(td_c)
    eps_clr = 1.24 * (e / (ta_c + KELVIN)) ** (1.0 / 7.0)
    c = np.clip(np.nan_to_num(cloud_frac, nan=0.0), 0, 1)
    return np.clip(c + (1 - c) * eps_clr, 0.5, 1.0)


def run_surface_model(F, p=MODEL):
    """1-D implicit conduction through an asphalt half-space (to `depth`, fixed deep temperature),
    surface energy balance linearised each minute:
        C dz/2 dTs/dt = (1-a) S + eps (eps_sky sigma Ta^4) - eps sigma Ts^4 - h (Ts - Ta) + k (T1 - Ts)/dz
    F: minute frame with airTempC, dewPointC, windKph (10 m), swRadWm2, cloudFrac (gaps filled)."""
    n = int(round(p["depth"] / p["dz"])) + 1
    dz, dtt, k = p["dz"], p["dt"], p["k"]
    C = p["rho"] * p["c"]
    ta = F.airTempC.to_numpy(float)
    td = F.dewPointC.to_numpy(float)
    u10 = F.windKph.to_numpy(float) / 3.6
    # 10 m to 2 m wind with the FAO-56 log profile (Allen et al. 1998, eq. 47)
    u = u10 * 4.87 / math.log(67.8 * 10.0 - 5.42) if p["wind_ref_height"] == 2.0 else u10
    sw = F.swRadWm2.to_numpy(float)
    eps_sky = sky_emissivity(ta, td, F.cloudFrac.to_numpy(float))
    t_deep = float(np.nanmean(ta)) + KELVIN
    T = np.full(n, t_deep)
    T[0] = ta[0] + KELVIN + 2.0
    out = np.empty((len(F), len(MODEL_OUTPUT_DEPTHS_CM)))
    nodes = [int(round(d / 100.0 / dz)) for d in MODEL_OUTPUT_DEPTHS_CM]
    a, eps = p["albedo"], p["emissivity"]
    r = k * dtt / (C * dz * dz)
    # banded matrix: rows 0 (upper), 1 (diag), 2 (lower)
    ab = np.zeros((3, n))
    ab[1, 1:-1] = 1 + 2 * r
    ab[0, 2:] = -r
    ab[2, :-2] = -r
    ab[1, -1] = 1.0
    ab[2, -2] = 0.0
    cs = C * dz / 2.0
    for i in range(len(F)):
        tak = ta[i] + KELVIN
        ts = T[0]
        h = vehrencamp_h(ts, tak, u[i])
        lw_in = eps * eps_sky[i] * SIGMA * tak ** 4
        q = (1 - a) * sw[i] + lw_in - eps * SIGMA * ts ** 4 - h * (ts - tak)
        dq = -4 * eps * SIGMA * ts ** 3 - h
        # surface row: cs (T0' - T0)/dt = q + dq (T0' - T0) + k (T1' - T0')/dz
        ab[1, 0] = cs / dtt - dq + k / dz
        ab[0, 1] = -k / dz
        rhs = T.copy()
        rhs[0] = cs / dtt * ts + q - dq * ts
        rhs[-1] = t_deep
        T = solve_banded((1, 1), ab, rhs, check_finite=False)
        out[i] = T[nodes] - KELVIN
    return out


# ================================================================== main build
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline", action="store_true")
    args = ap.parse_args()
    WORK.mkdir(exist_ok=True)
    OUT.mkdir(exist_ok=True)

    S, om_hourly = load_sessions()
    spans = venue_spans(S)
    venues = {r.trackId: dict(lat=r.lat, lon=r.lon, tz=r.tz) for r in S.drop_duplicates("trackId").itertuples()}
    print(f"{len(S)} sessions, {len(venues)} venues, {len(spans)} venue weekends", file=sys.stderr)

    # ---------------------------------------------------------- fetch (or read cache)
    iem = Cache(IEM_DIR, args.offline)
    met = Cache(METAR_DIR, args.offline)
    om = Cache(OM_DIR, args.offline)
    geo = json.loads(iem.get("https://mesonet.agron.iastate.edu/geojson/network/ASOS1MIN.geojson",
                             IEM_DIR / "meta/ASOS1MIN.geojson"))
    stations = choose_stations(geo, venues)
    asos, metar, hrrr, om_elev = {}, {}, {}, {}
    for sp in spans.itertuples():
        tag = f"{sp.firstSessionDate:%Y-%m-%d}"
        stem = f"{sp.fetchStartUtc:%Y%m%dT%H%M}_{sp.fetchEndUtc:%Y%m%dT%H%M}"
        for st in stations[sp.trackId]:
            body = iem.get(iem_url(st["station"], sp.fetchStartUtc, sp.fetchEndUtc),
                           IEM_DIR / st["station"] / f"{st['station']}_{stem}.csv")
            asos[(sp.trackId, tag, st["station"])] = parse_iem(body)
            body = met.get(metar_url(st["station"], sp.fetchStartUtc, sp.fetchEndUtc),
                           METAR_DIR / st["station"] / f"{st['station']}_{stem}.csv")
            metar[(sp.trackId, tag, st["station"])] = parse_metar(body, st["elevationM"])
        d0 = sp.fetchStartUtc.normalize()
        d1 = sp.fetchEndUtc.normalize()
        body = om.get(om_url(sp.lat, sp.lon, d0, d1), OM_DIR / sp.trackId / f"{d0:%Y-%m-%d}_{d1:%Y-%m-%d}.json")
        q, hh, elev = parse_om(body)
        hrrr[(sp.trackId, tag)] = (q, hh)
        om_elev[sp.trackId] = elev
    print(f"IEM 1-min fetched {iem.fetched}, cached {iem.hits}; METAR fetched {met.fetched}, cached {met.hits}; "
          f"Open-Meteo fetched {om.fetched}, cached {om.hits}", file=sys.stderr)

    # ---------------------------------------------------------- timing-archive inputs
    if not (LAKE / "raw/views/racetools").is_dir():
        raise SystemExit(f"timing archive not found at {LAKE}; set BRYCECAST_LAKE_DATA_ROOT (measured trackside tiers need it)")
    RT, RTL = load_racetools(spans)
    T71 = load_timing71(S)
    S, CAPS = resolve_windows(S, RTL, T71)
    print(f"RaceTools: {len(RTL)} logs at INDY NXT venues, {len(RT)} weather minutes; Timing71 spans {len(T71)}", file=sys.stderr)
    if not RT.empty:
        RT["utc"] = pd.NaT
        for tid, g in RT.groupby("trackId"):
            RT.loc[g.index, "utc"] = local_to_utc(g.local, venues[tid]["tz"]).to_numpy()
        RT = RT.dropna(subset=["utc"]).drop_duplicates(["trackId", "utc"]).set_index(["trackId", "utc"]).sort_index()

    # ---------------------------------------------------------- per venue-weekend minute frames + model
    frames, forcings, representative = {}, {}, {}
    for sp in spans.itertuples():
        tag = f"{sp.firstSessionDate:%Y-%m-%d}"
        idx = pd.date_range(sp.fetchStartUtc, sp.fetchEndUtc, freq="1min", inclusive="left")
        F = pd.DataFrame(index=idx)
        st = stations[sp.trackId]
        # airport priority: nearest station 1-min, nearest station METAR (5-min, interpolated),
        # second station 1-min, second station METAR. One location before finer resolution.
        layers = []
        for s in st:
            layers.append((f"{s['station']}_1min", asos[(sp.trackId, tag, s["station"])].reindex(idx)))
            layers.append((f"{s['station']}_metar", metar_to_minutes(metar[(sp.trackId, tag, s["station"])], idx)))
        for col in AIRPORT_COLS:
            val = pd.Series(np.nan, index=idx, dtype=object if col == "precipType" else float)
            src = pd.Series("", index=idx, dtype=object)
            for name, lay in layers:
                if col not in lay:
                    continue
                cand = lay[col]
                if col == "precipType":
                    cand = cand.where(cand.astype(str).str.len() > 0) if cand.notna().any() else cand
                fill = val.isna() & cand.notna()
                if col == "precipMm" and name.endswith("_metar"):
                    continue  # METAR precipitation is an hourly accumulation, not a per-minute amount
                val[fill] = cand[fill]
                src[fill] = name
            F["asos_" + col] = val
            F["asos_" + col + "Src"] = src
        q, hh = hrrr[(sp.trackId, tag)]
        F = F.join(om_to_minutes(q, hh, idx))
        if not RT.empty and sp.trackId in RT.index.get_level_values(0):
            rt = RT.loc[sp.trackId].reindex(idx)
        else:
            rt = pd.DataFrame(index=idx, columns=RT.columns if not RT.empty else [])
        live = rt.get("stationStale", pd.Series(dtype=object)).eq(False).reindex(idx, fill_value=False)
        F["rt_airTempC"] = f_to_c(pd.to_numeric(rt.get("airF"), errors="coerce")).where(live)
        F["rt_rhPct"] = pd.to_numeric(rt.get("rh"), errors="coerce").where(live)
        F["rt_dewPointC"] = f_to_c(pd.to_numeric(rt.get("dpF"), errors="coerce")).where(live)
        F["rt_heatIndexC"] = f_to_c(pd.to_numeric(rt.get("hiF"), errors="coerce")).where(live)
        F["rt_stationPressureHpa"] = (pd.to_numeric(rt.get("baroInHg"), errors="coerce") * INHG_HPA).where(live)
        F["rt_windRaw"] = pd.to_numeric(rt.get("wsRaw"), errors="coerce").where(live)
        F["rt_windDirDeg"] = (pd.to_numeric(rt.get("wdRaw"), errors="coerce") * 360.0 / 256.0).where(live)
        F["rt_stationStale"] = rt.get("stationStale")
        F["trackTempMeasuredC"] = pd.to_numeric(rt.get("trackMed"), errors="coerce")
        F["trackTempSensorMinC"] = pd.to_numeric(rt.get("trackMin"), errors="coerce")
        F["trackTempSensorMaxC"] = pd.to_numeric(rt.get("trackMax"), errors="coerce")
        F["trackTempSensorsLive"] = pd.to_numeric(rt.get("nLive"), errors="coerce")
        F["trackTempSensors"] = rt.get("liveSensors")
        F["rt_source"] = rt.get("source")
        # model forcing: the measured airport series where the nearest station is representative of
        # the track (<= 20 km and <= 100 m elevation difference), HRRR at the track otherwise and in gaps
        st0 = st[0]
        rep = st0["distanceKm"] <= REPRESENTATIVE_KM and abs(st0["elevationM"] - om_elev[sp.trackId]) <= REPRESENTATIVE_DZ_M
        representative[sp.trackId] = rep
        if rep:
            f_air = F.asos_airTempC.copy()
            f_src = pd.Series(np.where(f_air.notna(), "asos", ""), index=idx, dtype=object)
            short = f_air.interpolate(limit=10, limit_area="inside")
            f_src[f_air.isna() & short.notna()] = "asos_interp"
            f_air = short
            f_src[f_air.isna()] = "hrrr_gap"
            f_air = f_air.fillna(F.omAirTempC)
            f_dew = F.asos_dewPointC.interpolate(limit=10, limit_area="inside").fillna(F.omDewPointC)
            f_wind = F.asos_windKph.interpolate(limit=10, limit_area="inside").fillna(F.omWindKph)
        else:
            f_air, f_dew, f_wind = F.omAirTempC.copy(), F.omDewPointC.copy(), F.omWindKph.copy()
            f_src = pd.Series("hrrr_airport_not_representative", index=idx, dtype=object)
        f_dew = np.minimum(f_dew, f_air)
        forcing = pd.DataFrame({"airTempC": f_air, "dewPointC": f_dew, "windKph": f_wind,
                                "swRadWm2": F.swRadWm2.ffill().bfill().fillna(0.0),
                                "cloudFrac": (F.omCloudCoverPct / 100.0).ffill().bfill()}, index=idx)
        forcing = forcing.ffill().bfill()
        F["model_airSource"] = f_src
        mod = run_surface_model(forcing)
        for j, dcm in enumerate(MODEL_OUTPUT_DEPTHS_CM):
            F[f"model_d{dcm}cm"] = mod[:, j]
        F["trackTempModelSurfaceC"] = F.model_d0cm
        F["trackTempModelC"] = F[f"model_d{SENSOR_EQUIVALENT_DEPTH_CM}cm"]
        F["forcingAirTempC"] = forcing.airTempC
        # wet surface: model has no evaporation term; flag minutes with rain in the last hour
        wet_asos = F.asos_precipMm.fillna(0).rolling(60, min_periods=1).sum() > 0.1
        wet_type = F.asos_precipType.fillna("").str.contains(r"R|S|UP", regex=True)
        F["modelWetFlag"] = (wet_asos | wet_type.rolling(60, min_periods=1).max().astype(bool)
                             | (F.omPrecipMm.fillna(0).rolling(60, min_periods=1).sum() > 0.2))
        frames[(sp.trackId, tag)] = F
        forcings[(sp.trackId, tag)] = forcing.assign(measured=F.trackTempMeasuredC, wet=F.modelWetFlag)
        print(f"  built {sp.trackId} {tag}: {len(F)} min", file=sys.stderr)

    if os.environ.get("BRYCECAST_DUMP_FORCING"):
        pd.to_pickle(forcings, os.environ["BRYCECAST_DUMP_FORCING"])

    def frame_for(tid, date_local):
        for sp in spans[spans.trackId == tid].itertuples():
            if sp.firstSessionDate <= date_local <= sp.lastSessionDate:
                return frames[(tid, f"{sp.firstSessionDate:%Y-%m-%d}")]
        raise KeyError((tid, date_local))

    # ---------------------------------------------------------- per-session minute rows
    venue_elev = {tid: om_elev.get(tid) for tid in venues}
    station_meta = {s["station"]: s for v in stations.values() for s in v}
    rows = []
    for r in S.itertuples():
        F = frame_for(r.trackId, r.dateLocal)
        if r.timePrecision == "local_datetime":
            l0 = min(r.startLocal, r.windowStartLocal) - pd.Timedelta(minutes=EXACT_BEFORE_MIN)
            l1 = max(r.startLocal + pd.Timedelta(minutes=EXACT_AFTER_MIN), r.windowEndLocal)
            rowsrc = "exact_start_minus60_plus180"
        else:
            l0 = r.dateLocal + pd.Timedelta(hours=DAYTIME[0])
            l1 = r.dateLocal + pd.Timedelta(hours=DAYTIME[1])
            rowsrc = "date_only_local_daytime"
        u0, u1 = local_to_utc([l0, l1], r.tz)
        w0, w1 = local_to_utc([r.windowStartLocal, r.windowEndLocal], r.tz)
        sub = F.loc[u0:u1 - pd.Timedelta(minutes=1)].copy()
        sub.insert(0, "utc", sub.index)
        sub.insert(0, "sessionId", r.sessionId)
        sub["local"] = utc_to_local(sub.utc, r.tz).to_numpy()
        sub["inSession"] = (sub.utc >= w0) & (sub.utc < w1)
        sub["rowWindow"] = rowsrc
        rows.append(sub)
    M = pd.concat(rows, ignore_index=True)
    M = M.merge(S[["sessionId", "trackId", "tz"]], on="sessionId")

    # ---------------------------------------------------------- best-available columns, tiers, derived
    st1 = M.trackId.map(lambda t: stations[t][0]["station"])
    M["asosStation"] = M.asos_airTempCSrc.str.split("_").str[0].where(M.asos_airTempCSrc != "", st1)
    M["asosAirTempKind"] = M.asos_airTempCSrc.str.split("_").str[1].fillna("")
    M["asosDistanceKm"] = M.asosStation.map(lambda s: station_meta[s]["distanceKm"])
    M["asosElevDiffM"] = [round(station_meta[s]["elevationM"] - venue_elev[t], 1) if venue_elev.get(t) is not None else np.nan
                          for s, t in zip(M.asosStation, M.trackId)]
    AIRPORT_TIER = {"1min": "measured_airport_1min", "metar": "measured_airport_metar_interp"}

    def best(rt_col, asos_col, om_col, rt_tier="measured_trackside"):
        val = M[rt_col].copy() if rt_col else pd.Series(np.nan, index=M.index)
        src = pd.Series(np.where(val.notna(), "racetools_trackside", ""), index=M.index, dtype=object)
        tier = pd.Series(np.where(val.notna(), rt_tier, ""), index=M.index, dtype=object)
        if asos_col:
            f = val.isna() & M[asos_col].notna()
            val[f] = M.loc[f, asos_col]
            src[f] = "asos_" + M.loc[f, asos_col + "Src"].astype(str)
            tier[f] = M.loc[f, asos_col + "Src"].str.split("_").str[1].map(AIRPORT_TIER)
        if om_col:
            f = val.isna() & M[om_col].notna()
            val[f] = M.loc[f, om_col]
            src[f] = "hrrr_open_meteo"
            tier[f] = "modeled_nwp"
        tier[val.isna()] = "missing"
        return val, src, tier

    M["airTempC"], M["airTempSource"], M["airTempTier"] = best("rt_airTempC", "asos_airTempC", "omAirTempC")
    M["dewPointC"], M["dewPointSource"], M["dewPointTier"] = best("rt_dewPointC", "asos_dewPointC", "omDewPointC")
    M["rhPct"] = rh_from_dew(M.airTempC, M.dewPointC)
    M.loc[M.airTempTier == "measured_trackside", "rhPct"] = M.rt_rhPct
    M["rhTier"] = np.where(M.airTempTier == "measured_trackside", "measured_trackside", "derived")
    M["windKph"], M["windSource"], M["windTier"] = best(None, "asos_windKph", "omWindKph")
    M["windDirDeg"], _, _ = best(None, "asos_windDirDeg", "omWindDirDeg")
    M["gustKph"], M["gustSource"], M["gustTier"] = best(None, "asos_gustKph", "omGustKph")
    M["precipMm"], M["precipSource"], M["precipTier"] = best(None, "asos_precipMm", "omPrecipMm")
    # pressure at venue elevation: airport station pressure moved hypsometrically to the venue's DEM
    # elevation, every year. The trackside barometer stays in its own column (rt_stationPressureHpa):
    # its calibration is unknown and it reads 1-3.5 hPa off the airport-derived value at most venues.
    zst = M.asos_stationPressureHpaSrc.str.split("_").str[0].map(lambda s: station_meta[s]["elevationM"] if s in station_meta else np.nan)
    zv = M.trackId.map(venue_elev).astype(float)
    tv = (M.airTempC + KELVIN) * (1 + 0.61 * 0.622 * sat_vp_hpa(M.dewPointC) / 1000.0)
    M["pressureVenueHpa"] = M.asos_stationPressureHpa * np.exp(-(zv - zst) * G0 / (RD * tv))
    M["pressureTier"] = np.where(M.pressureVenueHpa.notna(), "derived_from_measured_airport", "missing")
    e = sat_vp_hpa(M.dewPointC)
    tk = M.airTempC + KELVIN
    M["airDensityKgM3"] = (M.pressureVenueHpa - e) * 100 / (RD * tk) + e * 100 / (RV * tk)
    M["radiationTier"] = np.where(M.swRadWm2.notna(), "modeled_nwp", "missing")
    # venue offset: mean (model - measured) over dry 2024-25 session minutes at each venue. Cross-year
    # transfer is tested in the checks (fit one year, apply to the other). Venues without measured
    # data (Arlington) get no adjustment.
    u = M[M.inSession].drop_duplicates(["trackId", "utc"])
    u = u[u.trackTempMeasuredC.notna() & ~u.modelWetFlag.astype(bool)]
    venue_offset = (u.trackTempModelC - u.trackTempMeasuredC).groupby(u.trackId).mean().round(2).to_dict()
    M["trackTempModelVenueAdjC"] = M.trackTempModelC - M.trackId.map(venue_offset).fillna(0.0)
    # track temperature: measured where a live sensor exists, venue-adjusted model otherwise
    M["trackTempC"] = M.trackTempMeasuredC
    M["trackTempSource"] = np.where(M.trackTempMeasuredC.notna(), "racetools_trackside_sensors_median", "")
    M["trackTempTier"] = np.where(M.trackTempMeasuredC.notna(), "measured_trackside", "")
    f = M.trackTempC.isna() & M.trackTempModelVenueAdjC.notna()
    M.loc[f, "trackTempC"] = M.loc[f, "trackTempModelVenueAdjC"]
    M.loc[f, "trackTempSource"] = np.where(M.loc[f, "trackId"].isin(list(venue_offset)),
                                           "surface_energy_balance_model_asos_hrrr_venue_adjusted",
                                           "surface_energy_balance_model_asos_hrrr_no_venue_data")
    M.loc[f, "trackTempTier"] = "modeled_physics"
    M.loc[M.trackTempC.isna(), "trackTempTier"] = "missing"
    M["utcIso"] = M.utc.dt.strftime("%Y-%m-%dT%H:%MZ")
    M["localIso"] = M.local.dt.strftime("%Y-%m-%dT%H:%M")

    cols = ["sessionId", "trackId", "utcIso", "localIso", "tz", "inSession", "rowWindow",
            "airTempC", "airTempSource", "airTempTier", "dewPointC", "dewPointSource", "dewPointTier", "rhPct", "rhTier",
            "windKph", "windDirDeg", "windSource", "windTier", "gustKph", "gustSource", "gustTier",
            "precipMm", "precipSource", "precipTier", "pressureVenueHpa", "pressureTier", "airDensityKgM3",
            "swRadWm2", "directRadWm2", "diffuseRadWm2", "dniWm2", "omCloudCoverPct", "radiationTier",
            "trackTempC", "trackTempSource", "trackTempTier", "trackTempMeasuredC", "trackTempSensorMinC",
            "trackTempSensorMaxC", "trackTempSensorsLive", "trackTempSensors", "trackTempModelC", "trackTempModelVenueAdjC",
            "trackTempModelSurfaceC",
            "model_airSource", "modelWetFlag",
            "asosStation", "asosDistanceKm", "asosElevDiffM", "asos_airTempC", "asos_airTempCSrc", "asos_dewPointC",
            "asos_windKph", "asos_windKphSrc", "asos_windDirDeg", "asos_gustKph", "asos_precipMm", "asos_precipType",
            "asos_stationPressureHpa", "asos_stationPressureHpaSrc", "asos_vis1Coeff",
            "rt_airTempC", "rt_rhPct", "rt_dewPointC", "rt_heatIndexC", "rt_stationPressureHpa", "rt_windRaw", "rt_windDirDeg", "rt_source",
            "omAirTempC", "omDewPointC", "omRhPct", "omWindKph", "omGustKph", "omWindDirDeg", "omPrecipMm"]
    Mo = M[cols].copy()
    for c in Mo.columns:
        if Mo[c].dtype.kind == "f":
            Mo[c] = Mo[c].round(3 if c.endswith("Mm") or c.startswith("airDensity") else 2)
    buf = io.StringIO()
    Mo.to_csv(buf, index=False, lineterminator="\n")
    with open(WORK / "weather_minute.csv.gz", "wb") as fh:
        with gzip.GzipFile(fileobj=fh, mode="wb", mtime=0, filename="") as gz:
            gz.write(buf.getvalue().encode())
    print(f"weather_minute.csv.gz: {len(Mo):,} rows", file=sys.stderr)

    # ---------------------------------------------------------- session aggregates
    agg_rows = []
    for r in S.itertuples():
        g = M[(M.sessionId == r.sessionId) & M.inSession]
        n = len(g)
        st = stations[r.trackId]
        row = dict(sessionId=r.sessionId, eventId=r.eventId, year=r.year, trackId=r.trackId, sessionType=r.sessionType,
                   sessionName=r.sessionName, timePrecision=r.timePrecision,
                   windowStartLocal=r.windowStartLocal.strftime("%Y-%m-%dT%H:%M"), windowEndLocal=r.windowEndLocal.strftime("%Y-%m-%dT%H:%M"),
                   windowStartUtc=local_to_utc([r.windowStartLocal], r.tz).iloc[0].strftime("%Y-%m-%dT%H:%MZ"),
                   windowEndUtc=local_to_utc([r.windowEndLocal], r.tz).iloc[0].strftime("%Y-%m-%dT%H:%MZ"),
                   windowStartSource=r.windowStartSource, windowEndSource=r.windowEndSource, windowMinutes=n,
                   windowCapture=r.windowCapture,
                   asosStations=";".join(f"{s['station']}({s['distanceKm']}km)" for s in st),
                   asosPrimary=st[0]["station"], asosPrimaryKm=st[0]["distanceKm"],
                   asosAirCoveragePct=round(100 * g.asos_airTempC.notna().mean(), 1) if n else np.nan,
                   asos1minAirCoveragePct=round(100 * g.asosAirTempKind.eq("1min").mean(), 1) if n else np.nan,
                   asosPrimary1minAirCoveragePct=round(100 * (g.asosAirTempKind.eq("1min") & g.asosStation.eq(st[0]["station"])).mean(), 1) if n else np.nan,
                   tracksideAirCoveragePct=round(100 * g.rt_airTempC.notna().mean(), 1) if n else np.nan,
                   trackTempMeasuredCoveragePct=round(100 * g.trackTempMeasuredC.notna().mean(), 1) if n else np.nan,
                   hrrrCoveragePct=round(100 * g.omAirTempC.notna().mean(), 1) if n else np.nan)
        # session track temperature: measured when the sensors cover at least half the session,
        # otherwise the venue-adjusted model; never a mix of the two within one session
        meas_ok = n > 0 and g.trackTempMeasuredC.notna().mean() >= 0.5
        g = g.assign(trackTempSessionC=g.trackTempMeasuredC if meas_ok else g.trackTempModelVenueAdjC)
        for c in ["airTempC", "dewPointC", "rhPct", "windKph", "pressureVenueHpa", "airDensityKgM3", "swRadWm2",
                  "omCloudCoverPct", "trackTempSessionC", "trackTempMeasuredC", "trackTempModelC", "trackTempModelVenueAdjC",
                  "asos_airTempC", "rt_airTempC", "omAirTempC"]:
            v = g[c].astype(float)
            row[c + "_mean"] = round(v.mean(), 2) if v.notna().any() else np.nan
            row[c + "_min"] = round(v.min(), 2) if v.notna().any() else np.nan
            row[c + "_max"] = round(v.max(), 2) if v.notna().any() else np.nan
            row[c + "_range"] = round(v.max() - v.min(), 2) if v.notna().any() else np.nan
        row["gustKph_max"] = round(g.gustKph.max(), 1) if g.gustKph.notna().any() else np.nan
        row["windDirDeg_vectorMean"] = round(circ_mean_deg(g.windDirDeg, g.windKph), 0) if n else np.nan
        row["precipMm_sum"] = round(g.precipMm.sum(min_count=1), 2) if n else np.nan
        row["precipMinutes"] = int((g.precipMm.fillna(0) > 0).sum()) if n else 0
        row["airTempTier"] = "/".join(sorted(set(g.airTempTier) - {"missing"})) if n else ""
        row["trackTempSessionTier"] = "measured_trackside" if meas_ok else ("modeled_physics" if n else "missing")
        row["trackTempSessionSource"] = ("racetools_trackside_sensors_median" if meas_ok else
                                         "surface_energy_balance_model_asos_hrrr" + ("_venue_adjusted" if venue_offset.get(r.trackId) is not None else "_no_venue_data"))
        row["airTempTiersInSession"] = row.pop("airTempTier")
        row["trackTempModelWetMinutes"] = int(g.modelWetFlag.sum()) if n else 0
        agg_rows.append(row)
    A = pd.DataFrame(agg_rows).sort_values("sessionId")
    A.to_csv(OUT / "weather_minute_sessions.csv", index=False, lineterminator="\n")

    # ---------------------------------------------------------- checks
    checks = build_checks(S, M, om_hourly, stations, venue_elev, RTL, CAPS, spans, iem, met, om)
    checks["trackTempModelVenueOffsetC"] = venue_offset
    checks["modelForcingAirportRepresentative"] = representative
    (OUT / "weather_minute_checks.json").write_text(json.dumps(checks, indent=1, sort_keys=False, default=str) + "\n")
    print("done", file=sys.stderr)


def build_checks(S, M, om_hourly, stations, venue_elev, RTL, CAPS, spans, iem, met, om):
    ch = {"schema": "brycecast-weather-minute-checks.v1", "modelParameters": MODEL,
          "staleRunMinutes": STALE_RUN_MIN, "daytimeHoursLocal": DAYTIME, "defaultDurationMin": DEFAULT_DURATION_MIN}
    ch["rawFiles"] = {"iemAsos1min": len(iem.manifest["files"]), "iemMetar": len(met.manifest["files"]),
                      "openMeteoMinutely15": len(om.manifest["files"])}
    ch["venueElevationM_openMeteoDem"] = venue_elev
    ch["stations"] = {t: [{**s, "elevDiffM": (round(s["elevationM"] - venue_elev[t], 1) if venue_elev.get(t) is not None else None)}
                          for s in v] for t, v in sorted(stations.items())}
    ins = M[M.inSession]
    # coverage by venue
    cov = {}
    for t, g in ins.groupby("trackId"):
        st = stations[t]
        cov[t] = {"sessions": int(g.sessionId.nunique()), "sessionMinutes": int(len(g)),
                  "asosAnyPct": round(100 * g.asos_airTempC.notna().mean(), 1),
                  "asos1minPct": round(100 * g.asosAirTempKind.eq("1min").mean(), 1),
                  "asosPrimary1minPct": round(100 * (g.asosAirTempKind.eq("1min") & g.asosStation.eq(st[0]["station"])).mean(), 1),
                  "asosPrimaryAnyPct": round(100 * (g.asosStation.eq(st[0]["station"]) & g.asos_airTempC.notna()).mean(), 1),
                  "asosPrimaryWindPct": round(100 * g.asos_windKph.notna().mean(), 1),
                  "tracksideAirPct": round(100 * g.rt_airTempC.notna().mean(), 1),
                  "trackTempMeasuredPct": round(100 * g.trackTempMeasuredC.notna().mean(), 1),
                  "hrrrPct": round(100 * g.omAirTempC.notna().mean(), 1)}
    ch["coverageByVenue"] = cov
    ch["coverageByYear"] = {int(y): {"sessions": int(g.sessionId.nunique()),
                                     "asosAnyPct": round(100 * g.asos_airTempC.notna().mean(), 1),
                                     "trackTempMeasuredPct": round(100 * g.trackTempMeasuredC.notna().mean(), 1),
                                     "sessionsWithAnyMeasuredTrackTemp": int(g.groupby("sessionId").trackTempMeasuredC.apply(lambda x: x.notna().any()).sum())}
                            for y, g in ins.assign(y=ins.sessionId.str[17:21]).groupby("y")}
    ch["windowSources"] = S.windowStartSource.value_counts().to_dict()
    ch["windowEndSources"] = S.windowEndSource.value_counts().to_dict()

    # RaceTools timestamp check: capture start minus dataset start, exact-time sessions with a matched capture
    x = S[S.windowEndSource.str.startswith("racetools")]
    offs = []
    for r in x.itertuples():
        cap = RTL[RTL.source == r.windowCapture]
        if len(cap):
            offs.append((cap.spanStartLocal.iloc[0] - r.startLocal).total_seconds() / 60)
    offs = np.array([o for o in offs if np.isfinite(o)])
    if len(offs):
        ch["racetoolsCaptureStartMinusScheduledStartMin"] = {"n": int(len(offs)), "median": float(np.median(offs)),
                                                             "p05": float(np.percentile(offs, 5)), "p95": float(np.percentile(offs, 95)),
                                                             "min": float(offs.min()), "max": float(offs.max())}
    ch["datasetStartOverriddenByCapture"] = S.loc[S.windowStartSource == "racetools_capture_span_overrides_dataset_start",
                                                  ["sessionId", "startLocal", "windowStartLocal", "windowEndLocal"]].astype(str).to_dict("records")

    # 1. ASOS vs the existing Open-Meteo hourly join, at the joined hour and at the session start
    def at(sid, local_ts, col, half=2):
        g = M[(M.sessionId == sid)]
        loc = pd.to_datetime(g.localIso)
        s = g[(loc >= local_ts - pd.Timedelta(minutes=half)) & (loc <= local_ts + pd.Timedelta(minutes=half))][col]
        return s.astype(float).mean() if s.notna().any() else np.nan

    def at_circ(sid, local_ts, col, wcol, half=2):
        g = M[(M.sessionId == sid)]
        loc = pd.to_datetime(g.localIso)
        s = g[(loc >= local_ts - pd.Timedelta(minutes=half)) & (loc <= local_ts + pd.Timedelta(minutes=half))]
        return circ_mean_deg(s[col], s[wcol])

    recs = []
    for sid, w in om_hourly.items():
        hr = pd.Timestamp(w["observedAt"])
        st0 = pd.Timestamp(w["sourceSessionStart"])
        g = M[M.sessionId == sid]
        if g.empty:
            continue
        rec = dict(sessionId=sid, trackId=g.trackId.iloc[0], om_t=w.get("ambientTempC"), om_td=w.get("dewPointC"),
                   om_rh=w.get("relativeHumidityPct"), om_ws=w.get("windSpeedKph"), om_g=w.get("windGustKph"),
                   om_wd=w.get("windDirectionDeg"), om_p=w.get("pressureHpa"), om_pr=w.get("precipitationMm"),
                   om_sw=w.get("shortwaveRadiationWm2"), om_soil=w.get("soilTemp0To7CmC"))
        for tag, ts in (("hr", hr), ("st", st0)):
            rec[f"a_t_{tag}"] = at(sid, ts, "asos_airTempC")
            rec[f"a_td_{tag}"] = at(sid, ts, "asos_dewPointC")
            rec[f"a_ws_{tag}"] = at(sid, ts, "asos_windKph", 1)
            rec[f"a_g_{tag}"] = at(sid, ts, "asos_gustKph", 5)
            rec[f"a_wd_{tag}"] = at_circ(sid, ts, "asos_windDirDeg", "asos_windKph", 1)
            rec[f"a_p_{tag}"] = at(sid, ts, "asos_stationPressureHpa")
            rec[f"rt_t_{tag}"] = at(sid, ts, "rt_airTempC")
            rec[f"rt_rh_{tag}"] = at(sid, ts, "rt_rhPct")
            rec[f"tt_meas_{tag}"] = at(sid, ts, "trackTempMeasuredC")
        # ASOS pressure reduced to mean sea level for comparison with Open-Meteo pressure_msl
        stn = M.loc[M.sessionId == sid, "asosStation"].iloc[0]
        z = next(s["elevationM"] for s in stations[rec["trackId"]] if s["station"] == stn)
        for tag in ("hr", "st"):
            p, t = rec[f"a_p_{tag}"], rec[f"a_t_{tag}"]
            rec[f"a_pmsl_{tag}"] = p * (1 - 0.0065 * z / (t + 0.0065 * z + KELVIN)) ** -5.257 if np.isfinite(p) and np.isfinite(t) else np.nan
            rec[f"a_rh_{tag}"] = float(rh_from_dew(rec[f"a_t_{tag}"], rec[f"a_td_{tag}"])) if np.isfinite(rec[f"a_td_{tag}"]) else np.nan
        recs.append(rec)
    X = pd.DataFrame(recs)
    xc = {}
    for tag, label in (("hr", "asosAtJoinedHour"), ("st", "asosAtSessionStart")):
        xc[label] = {"airTempC": err_stats(X.om_t, X[f"a_t_{tag}"]), "dewPointC": err_stats(X.om_td, X[f"a_td_{tag}"]),
                     "rhPct": err_stats(X.om_rh, X[f"a_rh_{tag}"]), "windKph": err_stats(X.om_ws, X[f"a_ws_{tag}"]),
                     "gustKph": err_stats(X.om_g, X[f"a_g_{tag}"]), "pressureMslHpa": err_stats(X.om_p, X[f"a_pmsl_{tag}"]),
                     "windDirDeg": err_stats(circ_diff(X.om_wd, X[f"a_wd_{tag}"]), np.zeros(len(X)))}
        xc[label.replace("asos", "trackside")] = {"airTempC": err_stats(X.om_t, X[f"rt_t_{tag}"]), "rhPct": err_stats(X.om_rh, X[f"rt_rh_{tag}"])}
    xc["note"] = "pred = existing Open-Meteo hourly value; obs = measured value. bias = Open-Meteo minus measured."
    xc["openMeteoSoilTemp0to7VsMeasuredTrackTempAtStart"] = err_stats(X.om_soil, X.tt_meas_st)
    xc["byVenueAirTempAtStart"] = {t: err_stats(g.om_t, g.a_t_st) for t, g in X.groupby("trackId")}
    ch["crossCheckExistingOpenMeteoHourly"] = xc

    # 2. airport vs trackside, HRRR vs both (in-session minutes)
    a = {}
    for t, g in ins.groupby("trackId"):
        a[t] = {"airTempC_asosMinusTrackside": err_stats(g.asos_airTempC, g.rt_airTempC),
                "airTempC_hrrrMinusTrackside": err_stats(g.omAirTempC, g.rt_airTempC),
                "airTempC_hrrrMinusAsos": err_stats(g.omAirTempC, g.asos_airTempC),
                "rhPct_asosMinusTrackside": err_stats(rh_from_dew(g.asos_airTempC, g.asos_dewPointC), g.rt_rhPct),
                "pressureHpa_asosAtVenueMinusTrackside": err_stats(g.pressureVenueHpa.where(g.pressureTier != "measured_trackside",
                                                                     g.asos_stationPressureHpa * np.exp(-(g.trackId.map(venue_elev).astype(float) - g.asosStation.map(lambda s: next(x["elevationM"] for v in stations.values() for x in v if x["station"] == s))) * G0 / (RD * (g.airTempC + KELVIN)))),
                                                                     g.rt_stationPressureHpa)}
    allg = ins
    a["ALL"] = {"airTempC_asosMinusTrackside": err_stats(allg.asos_airTempC, allg.rt_airTempC),
                "airTempC_hrrrMinusTrackside": err_stats(allg.omAirTempC, allg.rt_airTempC),
                "airTempC_hrrrMinusAsos": err_stats(allg.omAirTempC, allg.asos_airTempC),
                "dewPointC_hrrrMinusAsos": err_stats(allg.omDewPointC, allg.asos_dewPointC),
                "windKph_hrrrMinusAsos": err_stats(allg.omWindKph, allg.asos_windKph),
                "rhPct_asosMinusTrackside": err_stats(rh_from_dew(allg.asos_airTempC, allg.asos_dewPointC), allg.rt_rhPct)}
    ch["crossCheckMinuteLevel"] = a

    # 3. trackside wind channel: units and direction against ASOS
    w = ins[ins.rt_windRaw.notna() & ins.asos_windKph.notna()]
    if len(w):
        mph = w.asos_windKph / 1.609344
        good = w.groupby("trackId").rt_windRaw.apply(lambda s: s.nunique() > 3)
        wv = w[w.trackId.map(good)]
        ch["tracksideWind"] = {"minutes": int(len(w)), "venuesWithVaryingWindChannel": int(good.sum()),
                               "meanRaw": round(float(wv.rt_windRaw.mean()), 2), "meanAsosMph": round(float((wv.asos_windKph / 1.609344).mean()), 2),
                               "meanAsosKt": round(float((wv.asos_windKph / KT_KPH).mean()), 2),
                               "corrRawVsAsos": round(float(np.corrcoef(wv.rt_windRaw, wv.asos_windKph)[0, 1]), 3) if len(wv) > 2 else None,
                               "dirDiffDeg": err_stats(circ_diff(wv.rt_windDirDeg, wv.asos_windDirDeg)[wv.asos_windKph > 10], np.zeros(int((wv.asos_windKph > 10).sum())))}

    # 4. track-surface model validation against measured trackside sensors.
    # Session minutes only, each venue-minute counted once (groups, combined classifications and
    # Race 1/Race 2 qualifying share minutes), rain-affected minutes reported separately.
    u = ins.drop_duplicates(["trackId", "utcIso"])
    v = u[u.trackTempMeasuredC.notna() & u.trackTempModelC.notna()].copy()
    v["year"] = v.sessionId.str[17:21]
    dry = v[~v.modelWetFlag]
    ev = lambda g, col="trackTempModelC": err_stats(g[col], g.trackTempMeasuredC)
    mv = {"note": "pred = model, obs = median of live trackside sensors; bias = model minus measured; in-session venue-minutes",
          "outputDepthSelection": {f"{d}cm": {y: ev(g, f"model_d{d}cm") for y, g in dry.groupby("year")} for d in MODEL_OUTPUT_DEPTHS_CM},
          "selectionRule": f"depth with the lowest 2024 RMSE ({SENSOR_EQUIVALENT_DEPTH_CM} cm); 2025 is the held-out check",
          "allMinutes": ev(v), "dryMinutes": ev(dry), "wetFlaggedMinutes": ev(v[v.modelWetFlag]),
          "surfaceSkin_dryMinutes": ev(dry, "trackTempModelSurfaceC"),
          "byYear": {y: ev(g) for y, g in dry.groupby("year")},
          "byVenue": {t: ev(g) for t, g in dry.groupby("trackId")},
          "byVenueYearBias": {f"{t}|{y}": ev(g).get("bias") for (t, y), g in dry.groupby(["trackId", "year"])},
          "bySessionType": {t: ev(g) for t, g in dry.merge(S[["sessionId", "sessionType"]], on="sessionId").groupby("sessionType")},
          "byLocalHour": {int(h): ev(g) for h, g in dry.groupby(pd.to_datetime(dry.localIso).dt.hour)}}
    bins = pd.cut(dry.swRadWm2, [-1, 150, 400, 700, 2000], labels=["<150", "150-400", "400-700", ">700"])
    mv["byHrrrRadiation"] = {str(b): ev(g) for b, g in dry.groupby(bins, observed=True)}
    sm = dry.groupby("sessionId").agg(mod=("trackTempModelC", "mean"), meas=("trackTempMeasuredC", "mean"),
                                      modR=("trackTempModelC", lambda x: x.max() - x.min()),
                                      measR=("trackTempMeasuredC", lambda x: x.max() - x.min()), n=("trackTempModelC", "size"))
    sm = sm[sm.n >= 10]
    mv["sessionMeans"] = err_stats(sm["mod"], sm.meas)
    mv["sessionWithinRange"] = err_stats(sm.modR, sm.measR)
    # the spread between the track's own sensors bounds what any one-number track temperature can mean
    sp = dry.trackTempSensorMaxC - dry.trackTempSensorMinC
    mv["measuredSensorSpreadC"] = {"median": round(float(sp.median()), 2), "p90": round(float(sp.quantile(0.9)), 2)}
    # empirical baselines fitted on 2024, tested on 2025, for context
    tr, te = dry[dry.year == "2024"], dry[dry.year == "2025"]
    off = float((tr.trackTempMeasuredC - tr.asos_airTempC).median())
    X = np.column_stack([np.ones(len(tr)), tr.asos_airTempC, tr.swRadWm2])
    ok = np.isfinite(X).all(axis=1) & tr.trackTempMeasuredC.notna().to_numpy()
    beta = np.linalg.lstsq(X[ok], tr.trackTempMeasuredC.to_numpy()[ok], rcond=None)[0]
    mv["baselinesFit2024Test2025"] = {
        "airPlusConstant": {"offsetC": round(off, 2), **err_stats(te.asos_airTempC + off, te.trackTempMeasuredC)},
        "linearAirAndRadiation": {"coef": [round(float(b), 4) for b in beta],
                                  **err_stats(beta[0] + beta[1] * te.asos_airTempC + beta[2] * te.swRadWm2, te.trackTempMeasuredC)},
        "model": ev(te)}
    # does a per-venue offset learned in one year carry to the other? (reported, not applied)
    vt = {}
    for a_, b_ in (("2024", "2025"), ("2025", "2024")):
        bias_a = dry[dry.year == a_].assign(e=lambda d: d.trackTempModelC - d.trackTempMeasuredC).groupby("trackId").e.mean()
        tb = dry[dry.year == b_]
        corr = tb.trackTempModelC - tb.trackId.map(bias_a).fillna(0)
        vt[f"fit{a_}Test{b_}"] = {"withVenueOffset": err_stats(corr, tb.trackTempMeasuredC), "without": ev(tb)}
        sm_b = tb.assign(corr=corr).groupby("sessionId").agg(c=("corr", "mean"), m=("trackTempMeasuredC", "mean"),
                                                             r=("trackTempModelC", "mean"), n=("corr", "size"))
        sm_b = sm_b[sm_b.n >= 10]
        vt[f"fit{a_}Test{b_}"]["sessionMeansWithVenueOffset"] = err_stats(sm_b.c, sm_b.m)
        vt[f"fit{a_}Test{b_}"]["sessionMeansWithout"] = err_stats(sm_b.r, sm_b.m)
    mv["venueOffsetTransfer"] = vt
    ch["trackTempModelValidation"] = mv

    # decode consistency: the record's own dew point against Magnus from its air temperature and RH
    rr = u[u.rt_airTempC.notna() & u.rt_rhPct.notna() & u.rt_dewPointC.notna()]
    ch["racetoolsDecodeConsistency"] = {
        "dewPointReportedVsMagnusFromAirAndRh": err_stats(rr.rt_dewPointC, dew_from_rh(rr.rt_airTempC, rr.rt_rhPct)),
        "note": "reported dew point is whole degrees F; RH whole percent; air whole degrees F"}

    # 5. rule of thumb: track minus air in full sun vs overcast, measured and modeled (venue-minutes once)
    r = u[u.trackTempMeasuredC.notna() & u.rt_airTempC.notna()]
    q = lambda x: {"n": int(len(x)), "median": round(float(x.median()), 1), "p10": round(float(x.quantile(0.1)), 1),
                   "p90": round(float(x.quantile(0.9)), 1)} if len(x) else {"n": 0}
    ch["trackMinusAirRuleOfThumb"] = {
        "measured_fullSun_GHIgt700": q((r.trackTempMeasuredC - r.rt_airTempC)[r.swRadWm2 > 700]),
        "measured_partSun_GHI150to700": q((r.trackTempMeasuredC - r.rt_airTempC)[r.swRadWm2.between(150, 700)]),
        "measured_overcast_GHIlt150": q((r.trackTempMeasuredC - r.rt_airTempC)[r.swRadWm2 < 150]),
        "model_fullSun_GHIgt700": q((u.trackTempModelC - u.asos_airTempC)[u.swRadWm2 > 700]),
        "model_overcast_GHIlt150": q((u.trackTempModelC - u.asos_airTempC)[u.swRadWm2 < 150]),
        "model2026_fullSun_GHIgt700": q((u.trackTempModelC - u.asos_airTempC)[(u.swRadWm2 > 700) & u.sessionId.str.contains("_2026_")]),
        "note": "GHI is HRRR shortwave radiation; measured uses the trackside air sensor, model uses the airport air temperature."}
    # airport-minus-trackside air temperature by radiation (is the trackside sensor sun-heated?)
    d = u[u.rt_airTempC.notna() & u.asos_airTempC.notna()]
    ch["tracksideMinusAirportAirByRadiation"] = {str(b): q(g.rt_airTempC - g.asos_airTempC)
                                                 for b, g in d.groupby(pd.cut(d.swRadWm2, [-1, 150, 400, 700, 2000]), observed=True)}
    return ch


if __name__ == "__main__":
    main()
