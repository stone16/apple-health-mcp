import { fields, mean, numericFields, shift, validDate, type Day, type Field } from "./db";

export class InputError extends Error {}
export class WatchColumnError extends InputError {}
const invalid = () => { throw new InputError("invalid_payload"); };
const empty = (value: unknown) => value == null || (typeof value === "string" && !value.trim());

type LineFailure = "invalid_value" | "unknown_watch_unit" | "ambiguous_value";
type DropReason = LineFailure | "outside_window" | "unknown_stand_value" | "unknown_sleep_stage"
  | "incomplete_sleep_day" | "incomplete_watch_day" | "conflicting_watch_samples"
  | "unsupported_metric" | "empty_value" | "payload_rejected" | "write_failed" | "text_fields_discarded";
type ColumnRejection = "sample_cap_reached" | "column_mismatch";
export interface IngestTally {
  records: (DropReason | undefined)[] | null;
  rejected?: { count: number; reason: ColumnRejection };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InputError("invalid_payload");
  return value as Record<string, unknown>;
}

function number(value: unknown): number {
  if (typeof value === "string") {
    const raw = value.trim();
    if (!/^\d+(?:\.\d+)?$/.test(raw)) return invalid();
    value = Number(raw);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return invalid();
  return value;
}

function timestamp(value: unknown) {
  const m = typeof value === "string" && /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{1,3})?\s*(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.exec(value);
  if (!m || !validDate(m[1])) return invalid();
  const wall = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ?? ""}Z`);
  const time = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ?? ""}${m[6]}`);
  if (!Number.isFinite(time)) return invalid();
  return { time, wall, date: m[1], clockHour: m[2] };
}

function sourceDay(value: unknown) {
  if (typeof value !== "string") return invalid();
  if (validDate(value)) return value;
  timestamp(value);
  return value.slice(0, 10);
}

const englishMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function lineDay(value: string) {
  const date = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(value)
    ?? /^(\d{4})年(\d{1,2})月(\d{1,2})日(?:[ \u00a0\u202f]?(?:(?:上午|下午)(?:[1-9]|1[0-2])|[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(value);
  const english = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4}) at (?:[1-9]|1[0-2]):[0-5]\d[ \u00a0\u202f](?:AM|PM)$/.exec(value);
  const normalized = date ? [date[1], date[2], date[3]]
    : english ? [english[3], String(englishMonths.indexOf(english[1]) + 1), english[2]] : undefined;
  return sourceDay(normalized ? normalized.map(part => part.padStart(2, "0")).join("-") : value);
}

const hour = 3600000;
const standTags = new Map([
  ["stood", true], ["站立", true],
  ["idle", false], ["静止", false], ["靜止", false], ["静息", false], ["靜息", false], ["閒置", false],
]);
const namedStages = ["core", "deep", "rem"] as const;
type AsleepTag = "asleep" | typeof namedStages[number];
type SleepTag = AsleepTag | "awake" | "inbed";
const sleepTags = new Map<string, SleepTag>([
  ["asleep", "asleep"], ["asleep unspecified", "asleep"], ["unspecified", "asleep"],
  ["睡眠时间", "asleep"], ["睡眠時間", "asleep"],
  ["core", "core"], ["asleep core", "core"], ["核心睡眠", "core"],
  ["deep", "deep"], ["asleep deep", "deep"], ["深度睡眠", "deep"], ["深睡", "deep"], ["深層睡眠", "deep"],
  ["rem", "rem"], ["asleep rem", "rem"], ["快速动眼睡眠", "rem"], ["快速動眼期", "rem"], ["快速眼動期", "rem"],
  ["awake", "awake"], ["清醒时间", "awake"], ["清醒", "awake"], ["清醒時間", "awake"],
  ["in bed", "inbed"], ["inbed", "inbed"], ["卧床时间", "inbed"], ["床上時間", "inbed"], ["臥牀時間", "inbed"],
]);
type Range = [number, number];
type Stage = { range: Range; tag: SleepTag | ""; record: number };
const sleepStages = {
  deep: "sleep_deep_hours",
  rem: "sleep_rem_hours",
  core: "sleep_core_hours",
  awake: "sleep_awake_hours",
} as const;
const sleepFields: readonly Field[] = ["sleep_hours", "sleep_raw", ...Object.values(sleepStages)];

function unionHours(ranges: Range[]) {
  ranges.sort(([a], [b]) => a - b);
  let total = 0;
  let lastEnd = -Infinity;
  for (const [start, end] of ranges) {
    total += Math.max(0, end - Math.max(start, lastEnd));
    lastEnd = Math.max(lastEnd, end);
  }
  return total / hour;
}

function partitionMs(samples: Stage[]) {
  const events: [time: number, tag: AsleepTag, delta: number][] = [];
  for (const { range: [start, end], tag } of samples) {
    if (tag === "" || tag === "awake" || tag === "inbed") continue;
    events.push([start, tag, 1], [end, tag, -1]);
  }
  events.sort(([a], [b]) => a - b);
  const active = { asleep: 0, core: 0, deep: 0, rem: 0 };
  const ms = { core: 0, deep: 0, rem: 0, unspecified: 0, conflict: 0 };
  let previous = events[0]?.[0] ?? 0;
  for (const [time, tag, delta] of events) {
    const elapsed = time - previous;
    // Attribute [previous, time) before applying the event at its end.
    if (elapsed > 0) {
      const stages = namedStages.filter(stage => active[stage] > 0);
      if (stages.length === 1) ms[stages[0]] += elapsed;
      else if (stages.length > 1) ms.conflict += elapsed;
      else if (active.asleep > 0) ms.unspecified += elapsed;
    }
    active[tag] += delta;
    previous = time;
  }
  return ms;
}

const displayUnits: Partial<Record<Field, readonly string[]>> = {
  resting_hr: ["count/min", "bpm", "次/分", "次/分钟", "次/分鐘", "次每分", "次每分钟", "次每分鐘"],
  hrv_ms: ["ms", "毫秒"],
  active_kcal: ["kcal", "千卡", "大卡"],
  weight_kg: ["kg"],
  exercise_min: ["min"],
  distance_km: ["km"],
};

function lineFailure(cause: InputError): LineFailure {
  if (cause.message === "unknown_watch_unit" || cause.message === "ambiguous_value") return cause.message;
  return "invalid_value";
}

function lineQuantity(field: keyof typeof numericFields, raw: string) {
  const parts = /^([0-9., '\u2019\u00a0\u202f]+)(.*)$/u.exec(raw.trim());
  if (!parts) return invalid();
  const unit = parts[2].trim().toLowerCase();
  if (unit && !displayUnits[field]?.includes(unit)) throw new InputError("unknown_watch_unit");
  const value = parts[1].trim();
  const grouped = /^[1-9]\d{0,2}([., '\u2019\u00a0\u202f])\d{3}(?:\1\d{3})*$/;
  if (field !== "steps" && field !== "stand_hours") {
    if (numericFields[field][1] >= 1000 && /^[1-9]\d{0,2}[.,]\d{3}$/.test(value)) {
      throw new InputError("ambiguous_value");
    }
    const decimal = /^(.+)([.,])(\d+)$/.exec(value);
    if (decimal) {
      const integer = decimal[1];
      if (/^\d+$/.test(integer)) return number(integer + "." + decimal[3]);
      if (grouped.test(integer) && !integer.includes(decimal[2])) {
        return number(integer.replace(/\D/g, "") + "." + decimal[3]);
      }
    }
  }
  if (grouped.test(value)) return number(value.replace(/\D/g, ""));
  if (!/^\d+$/.test(value)) return invalid();
  return number(value);
}

// A malformed record keeps its own code. Other members of a failed group
// inherit the first applicable reason in this order.
const rawFailures = ["unknown_stand_value", "conflicting_watch_samples", "unknown_watch_unit", "ambiguous_value",
  "invalid_value"] as const satisfies readonly DropReason[];
const watchWarnings = [...rawFailures, "unknown_sleep_stage", "incomplete_sleep_day",
  "incomplete_watch_day", "text_fields_discarded"] as const satisfies readonly DropReason[];

const haeWatch = {
  apple_exercise_time: ["exercise_min", { min: 1 }],
  resting_heart_rate: ["resting_hr", { "count/min": 1 }],
  heart_rate_variability: ["hrv_ms", { ms: 1 }],
  heart_rate_variability_sdnn: ["hrv_ms", { ms: 1 }],
  vo2_max: ["vo2_max", { "ml/kg/min": 1, "ml/(kg·min)": 1 }],
} satisfies Record<string, [Field, Record<string, number>]>;

const hae = {
  step_count: ["steps", { count: 1 }],
  walking_running_distance: ["distance_km", { km: 1, mi: 1.609344, m: 0.001 }],
  active_energy: ["active_kcal", { kcal: 1, kj: 1 / 4.184 }],
  weight_body_mass: ["weight_kg", { kg: 1, lb: 0.45359237 }],
  body_mass: ["weight_kg", { kg: 1, lb: 0.45359237 }],
} satisfies Record<string, [Field, Record<string, number>]>;

const watchColumns = {
  hrv: { cap: 1500, field: "hrv_ms_sample" },
  stand: { cap: 400, field: "stand" },
  sleep: { cap: 1500, field: "sleep" },
} as const;

function expandWatchColumns(root: Record<string, unknown>, lines: string, tally: IngestTally) {
  // Only a reserved control line opts in. Legacy objects may use any of the extra keys.
  if (!/^watch_columns_/m.test(lines)) return lines;
  const [window, marker, ...trailing] = lines.split("\n");
  const windowPrefix = "watch_window|";
  const kind = /^watch_columns_v1\|(hrv|stand|sleep)$/.exec(marker)?.[1] as keyof typeof watchColumns | undefined;
  if (trailing.length || !kind || !window.startsWith(windowPrefix) || !validDate(window.slice(windowPrefix.length))) {
    return invalid();
  }
  const { cap, field } = watchColumns[kind];
  const rawCount = root.count;
  const count = typeof rawCount === "string" && /^(?:0|[1-9][0-9]{0,15})$/.test(rawCount)
    ? Number(rawCount) : rawCount;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || Object.is(count, -0)) {
    throw new WatchColumnError("invalid_payload");
  }
  const reject = (reason: ColumnRejection): never => {
    tally.rejected = { count, reason };
    throw new WatchColumnError("invalid_payload");
  };
  // The count is checked before allocating per-record storage or inspecting any columns.
  if (count > cap) return reject("sample_cap_reached");
  const keys = kind === "sleep" ? ["start", "end", "value"] : ["start", "value"];
  if (Object.keys(root).length !== keys.length + 2) return reject("column_mismatch");
  const columns = keys.map(key => {
    const value = root[key];
    if (typeof value !== "string") return reject("column_mismatch");
    const tokens = value === "" ? [] : value.split("\n");
    if (tokens.length !== count) return reject("column_mismatch");
    for (const token of tokens) {
      if (!token.trim() || !/^[^|\x00-\x1f\x7f]{1,64}$/u.test(token)) return reject("column_mismatch");
      if (key !== "value") {
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/.test(token)) {
          return reject("column_mismatch");
        }
        try { timestamp(token); } catch (cause) {
          if (!(cause instanceof InputError)) throw cause;
          return reject("column_mismatch");
        }
      }
    }
    return tokens;
  });
  const rows = columns[0].map((start, i) => kind === "sleep"
    ? `sleep|${start}|${columns[1][i]}|${columns[2][i]}|`
    : `${field}|${start}|${columns[1][i]}`);
  return [window, ...rows].join("\n");
}

export function parseIngest(input: unknown, tally: IngestTally = { records: null },
  { discardText = false }: { discardText?: boolean } = {}): { days: Day[]; warnings: string[] } {
  const days = new Map<string, Day>();
  const seen = new Set<string>();
  const warnings = new Set<string>();
  const sleep = new Map<string, { samples: Stage[]; invalidInterval: boolean }>();
  type RawField = "resting_hr" | "hrv_ms" | "stand_hours";
  type RawDay = {
    samples: Map<number, number>;
    stood: Set<string>;
    records: number[];
    failures: Set<typeof rawFailures[number]>;
  };
  const rawByField = new Map<RawField, Map<string, RawDay>>();
  const direct = new Map<string, { records: number[]; conflict: boolean }>();
  let window: { start: string; end: string } | undefined;
  let since: ReturnType<typeof timestamp> | undefined;

  function drop(record: number, reason: DropReason) {
    tally.records![record] ??= reason;
  }

  function inWindow(date: string, record: number) {
    const inside = !window || (date >= window.start && date <= window.end);
    if (!inside) drop(record, "outside_window");
    return inside;
  }

  function validate(field: keyof typeof numericFields, raw: unknown) {
    const value = number(raw);
    const [min, max] = numericFields[field];
    if (value < min || value > max || ((field === "steps" || field === "stand_hours") && !Number.isInteger(value))) return invalid();
    return value;
  }

  function rawSample(field: RawField, dateValue: string, raw: string | undefined, record: number) {
    const { date, time, clockHour } = timestamp(dateValue);
    if (!inWindow(date, record)) return;
    seen.add(date);
    const byDay = rawByField.get(field) ?? new Map<string, RawDay>();
    const day: RawDay = byDay.get(date) ?? { samples: new Map(), stood: new Set(), records: [], failures: new Set() };
    byDay.set(date, day);
    rawByField.set(field, byDay);
    day.records.push(record);
    if (field === "stand_hours") {
      const value = standTags.get(raw?.trim().toLowerCase() ?? "");
      if (value === true) day.stood.add(clockHour);
      else if (value === undefined) {
        day.failures.add("unknown_stand_value");
        warnings.add("unknown_stand_value");
      }
      return;
    }
    let value: number;
    try {
      if (raw === undefined) return invalid();
      value = validate(field, lineQuantity(field, raw));
    } catch (cause) {
      if (window && cause instanceof InputError) day.failures.add(lineFailure(cause));
      throw cause;
    }
    if (day.samples.has(time) && day.samples.get(time) !== value) {
      day.failures.add("conflicting_watch_samples");
      warnings.add("conflicting_watch_samples");
    }
    day.samples.set(time, value);
  }

  function normalize(field: Field, raw: unknown) {
    if (field === "sleep_raw" || field === "notes") {
      if (typeof raw !== "string" || raw.length > (field === "notes" ? 1000 : 2000)) return invalid();
      return raw;
    }
    return validate(field, raw);
  }

  function set(date: string, field: Field, raw: unknown) {
    if (empty(raw)) return false;
    const value = normalize(field, raw);
    seen.add(date);
    const day = days.get(date) ?? { date };
    if (day[field] !== undefined && day[field] !== value) throw new InputError(`conflicting_${field}_${date}`);
    day[field] = value;
    days.set(date, day);
    return true;
  }

  function directSample(date: string, field: Field, raw: string, record: number) {
    if (!inWindow(date, record)) return;
    if (empty(raw)) {
      drop(record, "empty_value");
      return;
    }
    const value = normalize(field, field === "notes" || field === "sleep_raw" ? raw : lineQuantity(field, raw));
    if (!window) {
      set(date, field, value);
      return;
    }
    const key = date + "|" + field;
    const group = direct.get(key) ?? { records: [], conflict: false };
    const day = days.get(date) ?? { date };
    if (!group.conflict && day[field] !== undefined && day[field] !== value) {
      group.conflict = true;
      delete day[field];
      warnings.add("conflicting_watch_samples");
    }
    if (!group.conflict) day[field] = value;
    seen.add(date);
    days.set(date, day);
    group.records.push(record);
    direct.set(key, group);
  }

  function segment(startValue: unknown, endValue: unknown, label: unknown, record: number) {
    const end = timestamp(endValue);
    const date = new Date(end.wall + 6 * hour).toISOString().slice(0, 10);
    if (!validDate(date)) return invalid();
    if (!inWindow(date, record)) return;
    seen.add(date);
    const day = sleep.get(date) ?? { samples: [], invalidInterval: false };
    sleep.set(date, day);
    let start: ReturnType<typeof timestamp>;
    try {
      start = timestamp(startValue);
      if (end.time <= start.time || end.time - start.time > 24 * hour) return invalid();
    } catch (cause) {
      if (window && cause instanceof InputError) day.invalidInterval = true;
      throw cause;
    }
    const tag = sleepTags.get(typeof label === "string" ? label.trim().toLowerCase() : "") ?? "";
    day.samples.push({ range: [start.time, end.time], tag, record });
  }

  function discardDirect(date: string, fields: readonly Field[], reason: DropReason) {
    const day = days.get(date);
    for (const field of fields) {
      const group = direct.get(date + "|" + field);
      if (group) for (const record of group.records) drop(record, reason);
      if (day) delete day[field];
    }
  }

  function setDerived(date: string, values: [Field, number | string | null][], records: number[],
    relatedFields: readonly Field[] = values.map(([field]) => field)) {
    if (window) {
      const day = days.get(date);
      const conflict = relatedFields.some(field => direct.get(date + "|" + field)?.conflict)
        || values.some(([field, value]) => day?.[field] !== undefined && day[field] !== value);
      const invalidTotal = values.some(([field, value]) => field === "sleep_hours" && Number(value) > 24);
      if (conflict || invalidTotal) {
        const reason = conflict ? "conflicting_watch_samples" : "invalid_value";
        for (const record of records) drop(record, reason);
        discardDirect(date, relatedFields, reason);
        warnings.add(reason);
        return;
      }
    }
    for (const [field, value] of values) set(date, field, value);
  }

  const root = typeof input === "object" && input !== null && !Array.isArray(input) ? object(input) : {};
  if ("lines" in root) {
    if (typeof root.lines !== "string") return invalid();
    input = expandWatchColumns(root, root.lines, tally);
  }
  if (typeof input === "string") {
    const lines = input.split(/\r?\n/).filter(line => line.trim());
    const business = lines.filter(line => !line.startsWith("since|") && !line.startsWith("watch_window|"));
    tally.records = new Array(business.length);
    for (const line of lines.filter(line => line.startsWith("since|"))) {
      if (since) return invalid();
      since = timestamp(line.slice(6).trim());
    }
    for (const line of lines.filter(line => line.startsWith("watch_window|"))) {
      const end = line.slice("watch_window|".length);
      if (window || !validDate(end)) return invalid();
      window = { start: shift(end, -6), end };
    }
    for (const [record, line] of business.entries()) {
      const [field, date, ...value] = line.split("|");
      if (discardText && (field === "notes" || field === "sleep_raw")) {
        // Text the deployment cannot store must not participate in day validation or conflict detection.
        const reason = empty(value.join("|")) ? "empty_value" : "text_fields_discarded";
        if (reason === "text_fields_discarded") warnings.add(reason);
        drop(record, reason);
        continue;
      }
      try {
        if (field === "stand" && value.length === 1) rawSample("stand_hours", date, value[0], record);
        else if ((field === "resting_hr_sample" || field === "hrv_ms_sample") && (window || value.length === 1)) {
          rawSample(field === "resting_hr_sample" ? "resting_hr" : "hrv_ms", date,
            value.length === 1 ? value[0] : undefined, record);
        } else if (field === "sleep" && (window || value.length === 3)) {
          segment(value.length === 3 ? date : undefined, value[0], value[1], record);
        } else if (fields.includes(field as Field) && value.length && (field === "notes" || value.length === 1)) {
          directSample(lineDay(date), field as Field, value.join("|"), record);
        } else return invalid();
      } catch (cause) {
        if (!(cause instanceof InputError)) throw cause;
        const reason = lineFailure(cause);
        drop(record, reason);
        if (!window) {
          if (reason === "unknown_watch_unit") return invalid();
          throw cause;
        }
        warnings.add(reason);
      }
    }
  } else if ("data" in root) {
    const { metrics } = object(root.data);
    if (!Array.isArray(metrics)) return invalid();
    const groups = metrics.map(metric => {
      const { name, units, data } = object(metric);
      if (!Array.isArray(data)) return invalid();
      return { name, units, data };
    });
    tally.records = new Array(groups.reduce((total, group) => total + group.data.length, 0));
    let offset = 0;
    for (const { name, units, data } of groups) {
      const start = offset;
      offset += data.length;
      if (typeof name !== "string") return invalid();
      const key = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_");
      if (key === "sleep_analysis") {
        if (!["hr", "h", "hours"].includes(String(units).toLowerCase())) return invalid();
        for (const [i, entry] of data.entries()) {
          const sample = object(entry);
          if ("totalSleep" in sample) {
            const date = sourceDay(sample.date);
            const hasTotal = set(date, "sleep_hours", sample.totalSleep);
            const stages = Object.fromEntries(["asleep", "core", "deep", "rem", "awake", "inBed"]
              .filter(stage => !empty(sample[stage])).map(stage => [stage, number(sample[stage])]));
            if (!discardText && hasTotal && Object.keys(stages).length) set(date, "sleep_raw", JSON.stringify(stages));
            const stageWrites = Object.entries(sleepStages).map(([stage, field]) => set(date, field, stages[stage]));
            if (!hasTotal && !stageWrites.includes(true)) drop(start + i, "empty_value");
          } else {
            segment(sample.startDate ?? sample.start ?? sample.date, sample.endDate ?? sample.end, sample.value, start + i);
          }
        }
      } else {
        const watchKey = key.replace(/_$/, "");
        const watch = Object.hasOwn(haeWatch, watchKey) ? haeWatch[watchKey as keyof typeof haeWatch] : undefined;
        const metric = watch ?? (Object.hasOwn(hae, key) ? hae[key as keyof typeof hae] : undefined);
        if (!metric) {
          tally.records.fill("unsupported_metric", start, offset);
          continue;
        }
        const [field, conversions]: [Field, Record<string, number>] = metric;
        const unit = String(units).toLowerCase();
        if (!Object.hasOwn(conversions, unit)) {
          if (!watch) return invalid();
          warnings.add("unknown_watch_unit");
          tally.records.fill("unknown_watch_unit", start, offset);
          continue;
        }
        for (const [i, entry] of data.entries()) {
          const sample = object(entry);
          if (empty(sample.qty)) drop(start + i, "empty_value");
          else {
            const value = watch ? number(sample.qty) : Number((number(sample.qty) * conversions[unit]).toPrecision(12));
            set(sourceDay(sample.date), field, value);
          }
        }
      }
    }
  } else {
    const entries = "days" in root ? root.days : Array.isArray(input) ? input
      : typeof input === "object" && input !== null ? [input] : undefined;
    if (!Array.isArray(entries)) return invalid();
    tally.records = new Array(entries.length);
    for (const [record, entry] of entries.entries()) {
      const row = object(entry);
      const date = sourceDay(row.date);
      seen.add(date);
      const writes = fields.map(field => discardText && (field === "notes" || field === "sleep_raw")
        ? false : set(date, field, row[field]));
      const discarded = discardText && (!empty(row.notes) || !empty(row.sleep_raw));
      if (discarded) warnings.add("text_fields_discarded");
      if (!writes.includes(true)) drop(record, discarded ? "text_fields_discarded" : "empty_value");
    }
  }

  const firstSleepDay = [...sleep.keys()].sort()[0];
  let incompleteSleep = false;
  for (const [date, { samples, invalidInterval }] of sleep) {
    const sleepSamples = samples.filter(({ tag }) => tag !== "inbed");
    const unknown = samples.some(sample => !sample.tag);
    const edge = since ? Date.parse(date + "T00:00:00Z") - 6 * hour < since.wall : !window && date === firstSleepDay;
    if (unknown || edge || invalidInterval) {
      if (unknown) warnings.add("unknown_sleep_stage");
      if (unknown || edge) incompleteSleep = true;
      const reason = invalidInterval ? "invalid_value" : unknown ? "unknown_sleep_stage" : "incomplete_sleep_day";
      for (const { tag, record } of sleepSamples) drop(record, tag ? reason : "unknown_sleep_stage");
      if (window && (invalidInterval || sleepSamples.length)) discardDirect(date, sleepFields, reason);
      continue;
    }
    const ms = partitionMs(sleepSamples);
    const total = ms.core + ms.deep + ms.rem + ms.unspecified + ms.conflict;
    const values: [Field, number | string][] = [];
    if (total > 0) {
      if (!window && days.get(date)?.sleep_hours !== undefined) return invalid();
      values.push(["sleep_hours", total / hour]);
      if (!discardText) values.push(["sleep_raw", JSON.stringify({
        method: "stage_partition", unspecified_ms: ms.unspecified, conflict_ms: ms.conflict,
      })]);
      for (const stage of namedStages) values.push([sleepStages[stage], ms[stage] / hour]);
    }
    const awake = sleepSamples.filter(({ tag }) => tag === "awake").map(({ range }) => range);
    if (awake.length) values.push([sleepStages.awake, unionHours(awake)]);
    if (values.length) setDerived(date, values, sleepSamples.map(({ record }) => record), sleepFields);
  }
  if (incompleteSleep) warnings.add("incomplete_sleep_day");
  for (const [field, byDay] of rawByField) {
    const firstDay = [...byDay.keys()].sort()[0];
    for (const [date, day] of byDay) {
      const edge = since ? Date.parse(date + "T00:00:00Z") < since.wall : !window && date === firstDay;
      if (edge) warnings.add("incomplete_watch_day");
      const failure = rawFailures.find(reason => day.failures.has(reason)) ?? (edge ? "incomplete_watch_day" : undefined);
      if (failure) {
        for (const record of day.records) drop(record, failure);
        continue;
      }
      const value = field === "stand_hours" ? day.stood.size
        : mean([...day.samples].sort(([a], [b]) => a - b).map(([, sample]) => sample));
      setDerived(date, [[field, value]], day.records);
    }
  }
  for (const group of direct.values()) {
    if (group.conflict) for (const record of group.records) drop(record, "conflicting_watch_samples");
  }
  if (seen.size > 40) throw new InputError("too_many_days");
  return { days: [...days.values()].filter(day => Object.keys(day).length > 1),
    warnings: window ? watchWarnings.filter(warning => warnings.has(warning)) : [...warnings] };
}
