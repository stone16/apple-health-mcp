# Daily metrics

| Field | Meaning and unit |
| --- | --- |
| `date` | Source-local day, `YYYY-MM-DD` |
| `steps` | Step count |
| `distance_km` | Walking and running distance, km |
| `active_kcal` | Active energy, kcal |
| `exercise_min` | Exercise time, minutes |
| `stand_hours` | Count of distinct local hours with a Stood sample for Watch uploads |
| `sleep_hours` | Time asleep, hours |
| `sleep_deep_hours`, `sleep_rem_hours`, `sleep_core_hours`, `sleep_awake_hours` | Recorded stage durations, hours |
| `resting_hr` | Resting heart rate, beats per minute |
| `hrv_ms` | Heart rate variability (SDNN), ms |
| `vo2_max` | VO₂ max, mL/kg/min on sampling date |
| `weight_kg` | Mass, kg |
| `sleep_raw`, `notes` | Optional text |
| `updated_at` | Row update timestamp in UTC, distinct from the metric date |

Rows are returned newest first. Summary `days_with_data` counts rows, while
each average's `count` counts the rows with a number for that metric. Averages
weigh those days equally. Summary latest weight and VO₂ max are the latest
non-null values inside the selected window. For the weight's date use the first
row with a recorded weight. `get_trends` returns current and previous averages
and counts, current minus previous, and percentage change relative to the
previous average. Percentage is null if an average is missing or the prior
average is zero.

Segmented sleep uses the local 18:00 boundary. Stages can overlap across
sources, so use the reported `sleep_hours` total and include awake time only
when discussing it separately. Missing stages can also reflect what the source
uploaded.

Synthetic example: “From 2001-02-01 through 2001-02-07, recorded daily steps
averaged 6,100 across 5 of 7 days. The preceding seven days averaged 5,500
across 7 of 7 days. The observed difference was +600 steps/day, with less
coverage in the recent window.”
