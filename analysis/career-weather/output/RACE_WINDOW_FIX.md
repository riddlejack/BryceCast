# INDY NXT race windows: the replay feed's green and checkered

The race window (green flag to checkered flag) now comes from each race's replay feed (`analysis/replay-feeds/output/replay-feeds-manifest.json`: first green to last checkered) wherever the race has one, which is every INDY NXT race 2024-2026 (`scripts/lib/race-window.mjs`). Before, it was the schedule's start (no `actualStart` in the dataset for 36 of the 45 races) or Race Control's estimated green (`actualStart`, nine 2026 races), plus the winner's total time.

**Why.** The schedule's start is the planned time: the green came 4 to 14 minutes after it. The 2026 `actualStart` is Race Control's `estimatedGreenFlag`, also planned: within 2.2 minutes of the green for eight races, but World Wide Technology Raceway (6763) started 9.7 minutes after its estimate (green 16:44:39 CDT against 16:35). And the winner's total time leaves out red-flag stoppages: Mid-Ohio 2025 (6452) was stopped for 36 minutes, so the old window ended 43 minutes before the checkered; Detroit 2025 (6455) 8 minutes.

**The feeds' clocks.** Timing71 and the Race Control captures carry UTC; on the five 2026 races both cover, their greens agree within a second. A RaceTools feed carries the track's local wall clock labelled Z (the manifest's `clockCaveat`) and is read in the track's zone: its 28 greens then fall 4.2 to 10.7 minutes after the planned start, the same spread as the UTC feeds' greens on schedule-only races (6.5 to 13.5); read as UTC or as Eastern time they would be hours off. No RaceTools race overlaps a UTC source, so its clock cannot be checked to the second here.

**Before and after.** Before: commit af21923 (radar on, old windows). After: this branch. Both from the same minute table (`08_weather_minute.py`, sha256 d0acc01f…), the same radar extracts and the same rules; only the window moved. Figures are the minute files' in-session summaries, which the race record (`race-weather.json`) and race pages show.

**Headline:** 45 races. Window start moved -2 to 13 min, end -1 to 43 min. Wet or dry call changed: 0. Radar call changed: 0. Mean air temperature changed in 29 races, mean wind in 36, mean track temperature in 41, rain total in 1. Races with a call change, air moved 0.5 °C or more, or wind 1 km/h or more: 10. The race record's sky category changed in 1 (session_indy_nxt_2025_6454, World Wide Technology Raceway 2025: partly cloudy → clear); its wet/dry source changed in none.

| Race | Window before → after (local) | Start, end moved (min) | Call | Radar call | Air °C | Wind km/h | Track °C | Rain mm |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| session_indy_nxt_2024_6314 (barber_motorsports_park) | 10:05-10:51 → 10:14-11:01 | +9, +10 | dry | dry | 22.7 → 23 (+0.3) | 18.8 → 17.5 (-1.3) | 34.1 → 34.5 (+0.4) | 0 |
| session_indy_nxt_2024_6315 (indianapolis_motor_speedway_road_course) | 18:10-18:59 → 18:19-19:09 | +9, +10 | dry | dry | 20 | 16.9 → 15.6 (-1.3) | 33.7 → 33 (-0.7) | 0 |
| session_indy_nxt_2024_6316 (road_america) | 12:05-12:54 → 12:13-13:03 | +8, +9 | dry | dry | 21.8 | 24 → 24.4 (+0.4) | 39.8 | 0 |
| session_indy_nxt_2024_6317 (weathertech_raceway_laguna_seca) | 12:25-13:11 → 12:34-13:22 | +9, +11 | dry | dry | 25.2 | 8.6 → 9.8 (+1.2) | 54 → 54.5 (+0.5) | 0 |
| session_indy_nxt_2024_6318 (mid_ohio_sports_car_course) | 11:15-12:00 → 11:24-12:11 | +9, +11 | dry | dry | 26 | 6.2 → 7.2 (+1) | 42.2 → 42.8 (+0.6) | 0 |
| session_indy_nxt_2024_6319 (iowa_speedway) | 13:05-13:33 → 13:13-13:42 | +8, +9 | dry | dry | 30.3 → 30.6 (+0.3) | 20.9 → 21.7 (+0.8) | 48.5 → 48.2 (-0.3) | 0 |
| session_indy_nxt_2024_6320 (world_wide_technology_raceway) | 14:55-15:39 → 15:03-15:48 | +8, +9 | dry | dry | 31.8 → 32 (+0.2) | 23 → 22.9 (-0.1) | 51.3 → 51.1 (-0.2) | 0 |
| session_indy_nxt_2024_6321 (portland_international_raceway) | 10:10-10:49 → 10:18-10:59 | +8, +10 | dry | dry | 18.5 → 19.1 (+0.6) | 7.4 → 8 (+0.6) | 30.7 → 31.2 (+0.5) | 0 |
| session_indy_nxt_2024_6322 (the_milwaukee_mile) | 14:50-15:32 → 14:57-15:40 | +7, +8 | dry | dry | 29.1 | 16 → 16.3 (+0.3) | 45.9 → 45.7 (-0.2) | 0 |
| session_indy_nxt_2024_6323 (nashville_superspeedway) | 10:50-11:22 → 10:58-11:31 | +8, +9 | dry | dry | 29.1 → 29.3 (+0.2) | 20.3 → 21.6 (+1.3) | 37.5 → 37.7 (+0.2) | 0 |
| session_indy_nxt_2024_6324 (streets_of_st_petersburg) | 10:00-10:53 → 10:09-11:03 | +9, +10 | dry | dry | 23 → 23.1 (+0.1) | 22.1 → 22.4 (+0.3) | 29.8 → 30.6 (+0.8) | 0 |
| session_indy_nxt_2024_6325 (indianapolis_motor_speedway_road_course) | 13:00-13:46 → 13:09-13:57 | +9, +11 | dry | dry | 20.7 → 20.9 (+0.2) | 30.9 → 30.5 (-0.4) | 41.6 → 41.8 (+0.2) | 0 |
| session_indy_nxt_2024_6326 (streets_of_detroit) | 10:20-11:17 → 10:29-11:27 | +9, +10 | dry | dry | 19.8 → 20 (+0.2) | 11.5 → 11.9 (+0.4) | 22 → 22.3 (+0.3) | 0 |
| session_indy_nxt_2024_6327 (weathertech_raceway_laguna_seca) | 12:55-13:40 → 13:04-13:51 | +9, +11 | dry | dry | 21.8 → 22.1 (+0.3) | 10.2 → 10.5 (+0.3) | 54.9 → 55.4 (+0.5) | 0 |
| session_indy_nxt_2025_6442 (weathertech_raceway_laguna_seca) | 13:30-14:17 → 13:35-14:25 | +5, +8 | dry | dry | 19.2 | 20.2 → 20.7 (+0.5) | 47.5 → 47.6 (+0.1) | 0 |
| session_indy_nxt_2025_6443 (indianapolis_motor_speedway_road_course) | 13:00-13:47 → 13:06-13:54 | +6, +7 | dry | dry | 22.4 → 22.5 (+0.1) | 8.7 → 9.4 (+0.7) | 43.2 → 43.4 (+0.2) | 0 |
| session_indy_nxt_2025_6444 (indianapolis_motor_speedway_road_course) | 19:00-19:48 → 19:05-19:54 | +5, +6 | dry | dry | 20 | 11.4 | 32.8 → 32.3 (-0.5) | 0 |
| session_indy_nxt_2025_6445 (barber_motorsports_park) | 10:30-11:17 → 10:35-11:24 | +5, +7 | dry | dry | 17.4 → 17.5 (+0.1) | 16.6 → 16.2 (-0.4) | 33.8 → 34 (+0.2) | 0 |
| session_indy_nxt_2025_6446 (streets_of_st_petersburg) | 10:00-10:57 → 10:10-11:08 | +10, +11 | dry | dry | 22.5 → 22.4 (-0.1) | 16.4 → 16.2 (-0.2) | 32.4 → 33.3 (+0.9) | 0 |
| session_indy_nxt_2025_6447 (nashville_superspeedway) | 10:30-11:06 → 10:34-11:10 | +4, +4 | dry | dry | 28.9 | 7.2 → 7 (-0.2) | 37.1 → 37.4 (+0.3) | 0 |
| session_indy_nxt_2025_6448 (the_milwaukee_mile) | 10:30-11:12 → 10:34-11:16 | +4, +4 | dry | dry | 23.2 → 23.3 (+0.1) | 25.4 | 31.6 → 31.8 (+0.2) | 0 |
| session_indy_nxt_2025_6449 (portland_international_raceway) | 10:00-10:40 → 10:05-10:46 | +5, +6 | dry | dry | 25.1 → 25.2 (+0.1) | 6.1 → 7 (+0.9) | 37.4 → 37.6 (+0.2) | 0 |
| session_indy_nxt_2025_6450 (weathertech_raceway_laguna_seca) | 15:30-16:25 → 15:35-16:33 | +5, +8 | dry | dry | 18.1 → 18 (-0.1) | 19 → 18.7 (-0.3) | 46.7 → 46.4 (-0.3) | 0 |
| session_indy_nxt_2025_6451 (iowa_speedway) | 11:00-11:29 → 11:04-11:34 | +4, +5 | dry | dry | 24.9 | 20.1 | 41.7 → 41.8 (+0.1) | 0 |
| session_indy_nxt_2025_6452 (mid_ohio_sports_car_course) | 10:30-11:13 → 10:35-11:56 | +5, +43 | dry | dry | 30.4 → 31 (+0.6) | 19.5 → 19.8 (+0.3) | 42.1 → 43.9 (+1.8) | 0 |
| session_indy_nxt_2025_6453 (road_america) | 10:00-10:39 → 10:04-10:45 | +4, +6 | dry | dry | 30.3 → 30.4 (+0.1) | 24.4 → 23.9 (-0.5) | 44.2 → 44.5 (+0.3) | 0 |
| session_indy_nxt_2025_6454 (world_wide_technology_raceway) | 15:30-16:06 → 15:35-16:13 | +5, +7 | dry | dry | 29.8 → 29.7 (-0.1) | 15.3 → 15 (-0.3) | 44 → 43.8 (-0.2) | 0 |
| session_indy_nxt_2025_6455 (streets_of_detroit) | 10:30-11:26 → 10:35-11:40 | +5, +14 | dry | dry | 13.3 → 13.6 (+0.3) | 13.1 → 13.4 (+0.3) | 25.5 → 26.2 (+0.7) | 0 |
| session_indy_nxt_2026_6749 (streets_of_detroit) | 10:36-11:32 → 10:36-11:33 | 0, +1 | dry | dry | 18.9 | 11.9 | 34.1 → 34.2 (+0.1) | 0 |
| session_indy_nxt_2026_6750 (barber_motorsports_park) | 12:00-12:48 → 12:07-12:56 | +7, +8 | dry | dry | 15.6 → 15.8 (+0.2) | 11.7 → 11.8 (+0.1) | 35.7 → 36.4 (+0.7) | 0 |
| session_indy_nxt_2026_6751 (streets_of_st_petersburg) | 10:00-10:56 → 10:06-11:03 | +6, +7 | dry | dry | 20.5 → 20.8 (+0.3) | 13.3 → 12.9 (-0.4) | 30.3 → 31 (+0.7) | 0 |
| session_indy_nxt_2026_6752 (barber_motorsports_park) | 10:00-10:37 → 10:09-10:48 | +9, +11 | dry | dry | 16.5 → 17.4 (+0.9) | 19.1 → 18.3 (-0.8) | 26.3 → 27.4 (+1.1) | 0 |
| session_indy_nxt_2026_6753 (streets_of_arlington) | 09:30-10:02 → 09:43-10:17 | +13, +15 | dry | dry | 21.8 → 22.2 (+0.4) | 26.9 → 27.1 (+0.2) | 26.6 → 27.8 (+1.2) | 0 |
| session_indy_nxt_2026_6754 (road_america) | 11:06-11:45 → 11:08-11:48 | +2, +3 | dry | dry | 20.3 | 12.2 → 12.1 (-0.1) | 42.3 → 42.4 (+0.1) | 0 |
| session_indy_nxt_2026_6755 (nashville_superspeedway) | 12:05-12:40 → 12:05-12:40 | 0, 0 | dry | dry | 32.6 | 6.9 | 50.5 | 0 |
| session_indy_nxt_2026_6756 (indianapolis_motor_speedway_road_course) | 16:00-16:56 → 16:08-17:05 | +8, +9 | mixed | mixed | 17.5 → 17 (-0.5) | 8.5 → 9.9 (+1.4) | 26.7 → 26.2 (-0.5) | 0.71 → 0.89 (+0.2) |
| session_indy_nxt_2026_6757 (the_milwaukee_mile) | 10:06-10:52 → 10:05-10:52 | -1, 0 | dry | dry | 26.2 → 26.1 (-0.1) | 21 | 34.8 → 34.7 (-0.1) | 0 |
| session_indy_nxt_2026_6758 (weathertech_raceway_laguna_seca) | 09:30-10:12 → 09:40-10:23 | +10, +11 | dry | dry | 16.9 → 17.1 (+0.2) | 10 → 10.6 (+0.6) | 33.7 → 34.8 (+1.1) | 0 |
| session_indy_nxt_2026_6759 (weathertech_raceway_laguna_seca) | 15:30-16:22 → 15:38-16:31 | +8, +9 | dry | dry | 19.9 | 17.5 → 17.1 (-0.4) | 45.2 → 44.7 (-0.5) | 0 |
| session_indy_nxt_2026_6760 (mid_ohio_sports_car_course) | 10:08-10:45 → 10:07-10:45 | -1, 0 | dry | dry | 26 | 12.6 | 28.8 | 0 |
| session_indy_nxt_2026_6761 (mid_ohio_sports_car_course) | 13:08-13:56 → 13:08-13:56 | 0, 0 | dry | dry | 31.1 | 12.9 | 49.4 | 0 |
| session_indy_nxt_2026_6762 (road_america) | 11:36-12:25 → 11:37-12:27 | +1, +2 | dry | dry | 20.6 → 20.7 (+0.1) | 18.8 → 19 (+0.2) | 39.3 → 39.4 (+0.1) | 0 |
| session_indy_nxt_2026_6763 (world_wide_technology_raceway) | 16:35-17:19 → 16:44-17:29 | +9, +10 | dry | dry | 30.3 → 30.2 (-0.1) | 13.6 | 45.7 → 45.2 (-0.5) | 0 |
| session_indy_nxt_2026_6764 (portland_international_raceway) | 11:08-11:47 → 11:06-11:46 | -2, -1 | dry | dry | 20.9 | 11.9 → 12.1 (+0.2) | 36.8 → 36.7 (-0.1) | 0 |
| session_indy_nxt_2026_6765 (indianapolis_motor_speedway_road_course) | 14:30-15:09 → 14:40-15:21 | +10, +12 | dry | dry | 21.1 → 21.3 (+0.2) | 15.4 → 16.4 (+1) | 42.9 → 43.1 (+0.2) | 0 |

Every other series keeps its window: no race outside INDY NXT has a replay feed. The non-race sessions keep 08's windows.
