# Minute-level weather and track temperature, INDY NXT 2024–2026

Every INDY NXT session in the corpus (213 sessions, 13 venues, 2024–2026) now has weather minute by minute, and a track temperature. Built by [`scripts/08_weather_minute.py`](../scripts/08_weather_minute.py); numbers below come from [`weather_minute_checks.json`](weather_minute_checks.json).

**The headline:** measured track temperature already existed in the timing archive. Each RaceTools replay carries a once-a-minute weather record from the INDYCAR timing feed. It holds trackside air temperature, humidity and pressure, plus four track-surface temperature sensors placed at timing lines. That gives measured track temperature for **132 of 134 sessions in 2024–2025**. RaceTools has published nothing for 2026, so **all 79 sessions in 2026 use a modeled track temperature**. The model was validated against the 2024–2025 sensors, with a per-minute RMSE of about 3.8 °C.

## 1. Where measured track temperature was looked for

| Place | Result |
|---|---|
| Official INDY NXT documents, `data/career/raw/indy-nxt/report-details/` (563 PDFs: results, event summary, section results, top section times, lap chart, leader lap summary, overall results) | **None.** All 563 PDFs were re-extracted with `pdftotext -layout`. Apart from the venue name "WeatherTech Raceway", no page contains "temp", "weather", "humid", "wind" or "cloud". The 12 lap-chart XMLs and the per-session JSON from the results API have no weather fields either. |
| RaceTools captures in `~/.brycecast/data-lake` | **Yes, measured.** The `$W` record appears once a minute in 65 of 68 INDY NXT logs from 2024 and 55 of 75 from 2025; the ones without it are mostly private tests. INDYCAR logs from the same weekends carry the same station. Only one 2026 capture exists (Barber Race 2), and it has no `$W`. |
| Timing71 replays (420 archives, 2024–2026) | **None.** Every manifest's `trackDataSpec` is empty or holds qualifying-only fields, and a sample of 17,210 frames contains no weather terms. |
| Other series in `weatherObservations[]` | One row: IMSA Daytona 2025 (air 17.5 °C, track 34.6 °C, a single race-start value from Al Kamel). The 85 GB3 and Formula Ford rows have conditions text but no `trackTempC`. The IMSA row is not used, because it is one point at a venue INDY NXT does not race. |
| Public archives (about 15 minutes of searching) | Nothing else. INDYCAR results pages carry timing only. The RaceTools downloads page (checked 2026-11-02) lists 2008–2024 annual archives and a 2025 folder, with **no 2026 files**. The lake's own coverage catalog agrees. No public INDYCAR or INDY NXT track-temperature archive turned up. |

### Decoding the RaceTools `$W` record

RaceTools does not document this record. Its layout was inferred from the data, and the checks below support each field.

`$W ¦ N|R ¦ seq ¦ R.L ¦ time-of-day (hex, 1/10 000 s, track-local) ¦ air °F ¦ RH % ¦ pressure (inHg × 100, station level) ¦ wind (raw) ¦ wind direction (0–255, × 360/256) ¦ n sensors ¦ n × (timing-line name, temperature in 0.01 °C) ¦ heat index °F ¦ dew point °F`

- **Air, RH and dew point agree with each other.** The record's own dew point matches the Magnus value computed from its air temperature and RH (MAE 0.22 °C, n = 4,635), and the heat index tracks the NWS table.
- **The sensor scale is hundredths of a degree Celsius.** No other scale gives physical values. Hundredths of a degree Fahrenheit would put July tracks below freezing. Sensors read a few degrees above air under overcast skies (median +4.6 °C) and 12–28 °C above air in full sun.
- **The clock is track-local.** The record's time-of-day matches the dataset session starts at Eastern, Central and Pacific venues: capture start minus scheduled start has a median of −5 min and a 5–95 % range of −10 to +6 min, n = 72. Log headers use the capture PC's clock, which is Eastern. Heartbeat (`$H`) epochs are sometimes 0 or offset (+6 h in Nashville 2025 Practice), so capture spans come from the `$W` times.
- **Held values are removed.** When the station or a sensor drops out, the feed repeats the last value. Thirty or more identical consecutive minutes are treated as held. This rejects, for example, the constant 70 °F with no sensors in the 2024 Sebring and Laguna test logs.
- **The track temperature is the median of the live sensors.** Minimum, maximum and per-sensor values are kept. The four sensors differ by a median of 3.6 °C (90th percentile 8.6 °C). "Track temperature" is not one number to better than a few degrees.
- **The record is pooled per venue.** It comes from a venue station, not from a session, so INDYCAR logs and intersession sweeps fill gaps. That is why the 2025 IMS practice has measured values even though its own log is empty.

## 2. Sources and tiers

| Tier (column value) | Source | Years | Resolution |
|---|---|---|---|
| `measured_trackside` | RaceTools `$W`: air, RH, dew point, track-surface sensors | 2024–25 | 1 min |
| `measured_airport_1min` | NOAA NCEI ASOS one-minute data via IEM `asos1min.py`: temperature and dew point (whole °F), 2-minute mean wind and direction, 5-second peak gust, 1-minute precipitation, three station-pressure sensors | all | 1 min |
| `measured_airport_metar_interp` | IEM METAR archive (`asos.py`, MADIS 5-minute HFMETAR + routine + special). Temperature comes from the T-group: 0.1 °C in routine reports, whole °C in HFMETAR. It is interpolated only between reports ≤ 20 min apart; wind is taken from the nearest report within 5 min. Used where the one-minute archive has gaps. | all | ~5 min |
| `modeled_nwp` | NOAA HRRR via Open-Meteo historical-forecast API (`models=gfs_hrrr`, `minutely_15`): temperature, RH, dew point, wind, gusts, precipitation, global, direct, diffuse and DNI radiation, plus hourly cloud cover | all | 15 min, interpolated |
| `modeled_physics` | Asphalt surface energy-balance model (§5) | all | 1 min |
| `derived` | RH from dew point, pressure moved to venue elevation, air density | all | 1 min |

Airport priority per minute: the nearest station's one-minute data first, then its METARs, then the second station (one-minute data, then METARs), then HRRR. Location comes before resolution, so the series does not hop between airports. Every value records its source (`*Source`, `asos_*Src`) and tier.

**The NCEI one-minute archive has whole weekends missing.** These include IMS, WWTR, Detroit and Nashville 2025, Mid-Ohio and Detroit 2026, and most of Milwaukee 2026. This was confirmed at NCEI itself: the KCPS June 2025 file begins on the 16th, after the WWTR race. METARs fill those gaps.

## 3. Stations and coverage

Station distance is to the track coordinate. The elevation difference (dz) is station minus venue, where venue elevation is the Open-Meteo 90 m DEM value at the track. Percentages are shares of in-session minutes.

| Venue | Airports (km, dz) | Sessions | ASOS 1-min | Any airport | Measured track temp, 2024–25 | Airport drives model? |
|---|---|---|---|---|---|---|
| Barber | BHM 12.2, −4 m / EET 42.2, −24 m | 21 | 100 % | 100 % | 98 % | yes |
| IMS road course | EYE 6.2, +25 m / IND 11.2, +18 m | 27 | 70 % | 100 % | 100 % | yes |
| Iowa | MIW 48.8, +12 m / DSM 55.4, +9 m | 6 | 18 % | 100 % | 39 %¹ | no (distance) |
| Mid-Ohio | MFD 17.5, −17 m / MNN 37.0, −111 m | 21 | 56 % | 100 % | 93 % | yes |
| Nashville Superspeedway | BNA 26.2, +13 m (no second within 60 km) | 10 | 50 % | 100 % | 94 % | no (distance) |
| Portland | VUO 4.2, +4 m / PDX 7.3, +8 m | 18 | 100 % | 100 % | 100 % | yes |
| Road America | SBM 11.4, −92 m / FLD 40.2, −84 m | 21 | 100 % | 100 % | 100 % | yes |
| Arlington (2026 only) | GKY 9.3, +16 m / DFW 17.4, +6 m | 6 | 100 % | 100 % | n/a | yes |
| Detroit | DET 9.2, +4 m / DTW 26.3, +9 m | 18 | 35 % | 100 % | 100 % | yes |
| St. Petersburg | SPG 0.6, −2 m / PIE 16.7, 0 m | 17 | 100 % | 100 % | 95 % | yes |
| Milwaukee Mile | MKE 12.3, −11 m / RAC 33.0, −12 m | 9 | 63 % | 100 % | 89 % | yes |
| Laguna Seca | MRY 8.5, −183 m / SNS 15.6, −213 m | 30 | 73 % | 100 % | 100 % | no (elevation, coastal) |
| WWTR | CPS 9.1, +3 m / STL 23.5, +48 m | 9 | 55 % | 100 % | 100 % | yes |

¹ The 2025 Iowa Qualifications (`session_indy_nxt_2025_6596`) has no results, no capture and no schedule slot. It is probably cancelled, and its 12-hour daytime window drags this figure down. Iowa's other five sessions are 95–100 % measured.

HRRR covers 100 % of minutes everywhere. Measured track temperature by year: 2024 98 %, 2025 81 % (97 % without the Iowa daytime window), 2026 0 %.

## 4. Session windows

- **Minute rows.** Exact-time sessions get rows from start − 60 min to start + 180 min, extended if the window runs longer. Date-only sessions get local 07:00–19:00. `inSession` marks the session window.
- **Start.** The dataset's `actualStart ?? scheduledStart`, the same rule the hourly join used, for 125 sessions.
- **End.** The schedule-feed end where the dataset has one (52 sessions). Otherwise the matched RaceTools capture end (70), Timing71 capture end (1), or a default duration (2 sessions).
- **Date-only qualifying (78 sessions).** These are resolved from the captures:
  - RaceTools group logs give 40 group windows (2024–25).
  - Timing71 gives 12 windows (2026 St Pete, Arlington, Barber, IMS). These are the whole qualifying block, because the group is not resolved.
  - One session falls back to daytime (Iowa 2025, above).
- **Combined classifications (33).** These are not on-track sessions, and the 2026 schedule feed gives them a 5-minute placeholder slot. Their window is the union of their group windows.
- **Dataset conflict, WWTR 2025 Saturday.** The dataset says Practice 15:15 and Qualifications 19:00 Central. The RaceTools capture shows the cars running 14:10–15:02 (green at 14:16) and 17:50–18:48 (green at 18:06), on a clock that matches the dataset race start on Sunday to the minute. The weekend-schedule PDF's Saturday times look like Eastern time. The windows follow the capture (`racetools_capture_span_overrides_dataset_start`). **The canonical dataset was not changed; Jack should fix it at the source.**

## 5. Track-surface model

The model is used for all 2026 sessions and kept as a column for every session.

**Equations.** The model is a one-dimensional asphalt half-space: implicit finite differences on a 1 cm grid to 1 m, a fixed deep temperature (the mean forcing air temperature over the run), a 60 s step, and at least 2 days of spin-up before the first session of each weekend. The surface flux is linearized each step:

C·(Δz/2)·dTs/dt = (1−a)·S↓ + ε·εsky·σ·Ta⁴ − ε·σ·Ts⁴ − h·(Ts − Ta) + k·(T₁ − Ts)/Δz

- **Shortwave.** S↓ is HRRR global horizontal irradiance. Its 15-minute means are centred on their interval and interpolated to the minute.
- **Sky emissivity.** Clear sky follows Brutsaert (1975, *Water Resour. Res.* 11:742), εclr = 1.24·(e/Ta)^(1/7). All-sky follows the Crawford & Duchon (1999, *J. Appl. Meteor.* 38:474) form, εsky = c + (1−c)·εclr, with c the HRRR total cloud fraction. Vapour pressure comes from dew point by Magnus with the Alduchov & Eskridge (1996, *J. Appl. Meteor.* 35:601) constants.
- **Convection.** h = 698.24·[0.00144·Tm^0.3·U^0.7 + 0.00097·(Ts−Ta)^0.3] W m⁻² K⁻¹, forced plus free convection (Vehrencamp 1953, *Trans. AGU* 34:22, as used for pavements by Solaimanian & Kennedy 1993, *TRR* 1417, and Gui et al. 2007, *J. Mater. Civ. Eng.* 19:683). U is the 10 m wind reduced to 2 m with the FAO-56 log profile (Allen et al. 1998, eq. 47).
- **Parameters, not fitted.** Albedo a = 0.10, emissivity ε = 0.93, k = 1.3 W m⁻¹ K⁻¹, ρ = 2300 kg m⁻³, c = 900 J kg⁻¹ K⁻¹. Each lies inside the ranges reported for asphalt concrete in the pavement-temperature literature (Barber 1957, *HRB Bull.* 168; Hermansson 2000, *TRR* 1699, and 2004, *Cold Reg. Sci. Technol.* 40:1; Gui et al. 2007; Qin & Hiller 2014, *Energy Build.* 85:389). Albedo runs about 0.05 for new asphalt to about 0.2 for aged surfaces.
- **Forcing.** The nearest airport's measured air temperature, dew point and wind are used where that station is representative (≤ 20 km and ≤ 100 m elevation difference). Otherwise, and in airport gaps, HRRR at the track is used. Iowa, Nashville and Laguna use HRRR. At Laguna, Monterey airport runs 2.6 °C cooler than the trackside sensor (RMSE 4.1 °C), against −0.4 °C for HRRR.

**Three empirical choices, each disclosed:**

1. **Output depth.** The trackside sensors behave like the model 1 cm below the skin: damped and lagged. The depth (0, 1, 2 or 3 cm) was chosen on 2024 sessions only, and 2025 was held out. Dry in-session RMSE by depth:

   | Depth | 2024 RMSE | 2025 RMSE (held out) |
   |---|---|---|
   | 0 cm (skin) | 4.17 °C | 4.63 °C |
   | **1 cm** | **3.77 °C** | **3.82 °C** |
   | 2 cm | 4.00 °C | 3.75 °C |
   | 3 cm | 4.69 °C | 4.29 °C |

   `trackTempModelSurfaceC` keeps the skin value.
2. **No other fitting.** A scratch grid over albedo (0.06–0.22), conductivity (1.3, 2.0) and a convection multiplier (1.0, 1.5) found nothing that beat the defaults on the held-out year. That search is a negative result and is not in the script.
3. **Venue offset.** `trackTempModelVenueAdjC` subtracts each venue's mean dry-minute error over 2024–25: Laguna −6.8 °C, Mid-Ohio +3.4, Nashville +3.0, Detroit +2.4, Portland +2.1, Iowa +1.3, Road America +0.9, others within ±0.2. Arlington has no measured data and gets no adjustment. Cross-year test: an offset fitted on one year and applied to the other gives a per-minute RMSE of 3.82 → 3.56 °C (2024→2025) and 3.77 → 3.07 °C (2025→2024). Session means improve from 3.60 to 3.55 and from 4.13 to 3.47 °C. **For 2026, `trackTempC` uses this adjusted model.**

### Validation against the measured sensors (2024–25, dry in-session venue-minutes, n = 3,993)

| | Bias | MAE | RMSE | r | p95 abs error |
|---|---|---|---|---|---|
| Model, 1 cm, all years | +0.36 | 2.77 | 3.79 | 0.90 | 8.5 |
| Model, 2025 (held out for the depth choice) | +0.28 | 2.81 | 3.82 | 0.90 | 8.5 |
| Session means (n = 94 sessions) | +0.42 | 2.79 | 3.91 | 0.89 | 8.4 |
| Within-session range (max − min) | −0.27 | 1.24 | 1.80 | 0.48 | 3.3 |
| Baseline: airport air + 15.9 °C (fit 2024, test 2025) | −0.11 | 5.34 | 6.61 | 0.62 | 12.4 |
| Baseline: linear in air temperature and HRRR radiation (fit 2024, test 2025) | +0.40 | 4.90 | 5.97 | 0.72 | 11.1 |
| Rain-flagged minutes (n = 464) | +0.93 | 3.15 | 4.08 | 0.86 | 8.3 |

Error is largest in mid-afternoon convective weather (local hours 15–16, RMSE 5.3–8.8 °C; 13:00 is 4.6 °C), when HRRR places clouds wrongly in time. The physics roughly halves the error of the empirical rules.

**Rule of thumb.** In full sun (HRRR GHI > 700 W m⁻²), measured track minus trackside air has a median of +18.8 °C (10–90 %: +11.9 to +27.9). Under overcast skies (GHI < 150) it is +4.6 °C (+2.7 to +6.2). The model gives +19.9 °C (+14.8 to +25.8) and +8.4 °C (+5.1 to +12.9). The sunny case matches the usual 10–25 °C rule. The model runs warm under cloud.

**Uncertainty for modeled sessions (all of 2026).** Expect about ±3.6 °C RMSE per minute and ±3.5 °C for a session mean, with 1 in 20 minutes off by more than about 7 °C. The model is better within a session (range error RMSE 1.8 °C) than in absolute level. It has no evaporation term, so after rain it is too warm; `modelWetFlag` marks rain in the past hour from ASOS or HRRR. Every modeled value is labeled `modeled_physics`. None is measured.

## 6. Cross-checks of the weather inputs

**The existing Open-Meteo hourly join (135 sessions) against measured values.** Bias is Open-Meteo minus measured.

| At session start (±2 min) | Bias | RMSE | n |
|---|---|---|---|
| Air temperature vs airport | −0.43 °C | 1.70 °C | 135 |
| Air temperature vs trackside | −1.30 °C | 2.27 °C | 66 |
| Dew point vs airport | −0.03 °C | 1.67 °C | 135 |
| RH vs airport | +1.9 pt | 10.8 pt | 135 |
| Wind speed vs airport (2-min mean) | −2.2 km/h | 4.6 km/h | 135 |
| Wind direction vs airport | +7° | 34° | 134 |
| MSL pressure vs airport (reduced) | +0.51 hPa | 1.08 hPa | 135 |
| Gust vs airport | +9.8 km/h | 11.7 km/h | 115 |
| Hourly "soil temperature 0–7 cm" vs measured track | **−16.4 °C** | 17.8 °C | 66 |

- The gust row is not like for like: Open-Meteo gives an hourly maximum, ASOS a 5-second peak within the minute.
- At the joined hour instead of the start, the numbers are within 0.1 °C of these. The hourly model's error is representativeness, not timing.

**Minute level, in session.**

- Airport minus trackside air: −1.0 °C (RMSE 2.1). The trackside sensor reads warmer at most venues: by 2.3–2.8 °C at Iowa, Nashville, Laguna and Milwaukee, and by less than 0.4 °C at Barber, IMS, Portland and Detroit. The difference does not grow with sunshine (median +1.1 °C under cloud, +0.6 °C in full sun), so it reflects siting rather than a sun-heated shield.
- HRRR minus airport: +0.12 °C (RMSE 1.47). HRRR minus trackside: −0.79 °C (RMSE 1.64).
- Trackside barometer: 0.7–3.5 hPa off the airport pressure moved to venue elevation, usually higher; lower at Nashville and Milwaukee, where it also tracks poorly (r = 0.34 at Nashville).

## 7. What not to use, and how to use the rest

- **Cross-year comparisons.** Do not compare `trackTempC` or `airTempC` across 2024–25 and 2026 naively. Both switch tier in 2026, from trackside measured to model or airport. Trackside air reads about 1 °C above the airport, and the model carries the errors above. For anything spanning 2026, including the pre-registered confirmation year:
  - use `trackTempModelVenueAdjC` (or `trackTempModelC`) and `asos_airTempC` for every year;
  - or restrict to 2024–25 and use `trackTempMeasuredC`.
- **Trackside wind (`rt_windRaw`, `rt_windDirDeg`).** Do not use. The units are unknown: mean raw value 4.7 against 9.4 mph at the airport, r = 0.47. The direction is off by a mean of 53°, and at Mid-Ohio 2025 the vane reads 0 throughout. Wind comes from the airport (`windKph`).
- **Trackside barometer.** Kept only as `rt_stationPressureHpa`. `pressureVenueHpa` and `airDensityKgM3` are airport-derived in every year.
- **Hourly Open-Meteo soil temperature.** Not a track temperature: it reads 16 °C too cold.
- **Weak windows.** The 2026 date-only qualifying windows (St Pete, Arlington, Barber, IMS) are whole qualifying blocks, with groups unresolved. The 2026 practice and race windows are schedule-feed slots, not measured running. Two sessions use a default duration. The Iowa 2025 Qualifications is a 12-hour daytime window for a session that probably did not run.
- **Radiation.** Radiation is modeled in every year (HRRR); there is no measured sunshine.
- **One-minute airport data.** Temperatures are whole °F (0.56 °C steps). The interpolated METAR fill has whole-°C HFMETAR temperatures.

## 8. Files and reproduction

- `work/weather_minute.csv.gz` (git-ignored; 88,935 rows, 77 columns): one row per session per minute. It holds best-available columns with `*Source` and `*Tier`, plus each source separately (`asos_*`, `rt_*`, `om*`), the per-sensor string `trackTempSensors`, and the three model columns.
- `output/weather_minute_sessions.csv`: one row per session. It gives the window and its provenance, stations, coverage percentages, and mean, min, max and range of each variable. `trackTempSession*` uses measured values when sensors cover at least 50 % of the session (132 sessions), and the venue-adjusted model otherwise (81). The two are never mixed within a session.
- `output/weather_minute_checks.json`: every number above.
- **Raw downloads** (git-ignored, data release only), each directory with a `manifest.json` holding URL, retrieval time, sha256 and size:
  - `data/career/raw/weather/iem-asos1min/`: 69 files plus the station list;
  - `iem-asos-metar/`: 69 files;
  - `open-meteo-minutely15/`: 36 files;
  - `ncei-asos1min/`: the two KCPS files that confirm the gap.

  All requests were plain sequential GETs with a 1.5 s pause between them, retrieved on 2026-11-02.
- **Re-running.** Run `python analysis/performance-throughlines/scripts/08_weather_minute.py --offline` with numpy, pandas and scipy. It verifies every raw file's hash, needs the timing archive (`BRYCECAST_LAKE_DATA_ROOT`, default `~/.brycecast/data-lake`), and reproduces all three outputs byte for byte. Without `--offline`, it fetches only what is missing.
