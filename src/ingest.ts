import { fields, numericFields, validDate, type Day, type Field } from "./db";

export class InputError extends Error {}
const invalid = () => { throw new InputError("invalid_payload"); };
const empty = (value: unknown) => value == null || (typeof value === "string" && !value.trim());

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InputError("invalid_payload");
  return value as Record<string, unknown>;
}

function number(value: unknown, localized = false): number {
  if (typeof value === "string") {
    const raw = value.trim();
    value = localized && /^\d{1,3}(?:([,. \u00a0\u202f])\d{3})(?:\1\d{3})*$/.test(raw)
      ? raw.replace(/[^0-9]/g, "") : (localized ? raw.replace(",", ".") : raw);
    if (!/^\d+(?:\.\d+)?$/.test(value as string)) return invalid();
    value = Number(value);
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
  return { time, wall };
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
    ?? /^(\d{4})年(\d{1,2})月(\d{1,2})日[ \u00a0\u202f]?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.exec(value);
  const english = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4}) at (?:[1-9]|1[0-2]):[0-5]\d[ \u00a0\u202f](?:AM|PM)$/.exec(value);
  const normalized = date ? [date[1], date[2], date[3]]
    : english ? [english[3], String(englishMonths.indexOf(english[1]) + 1), english[2]] : undefined;
  return sourceDay(normalized ? normalized.map(part => part.padStart(2, "0")).join("-") : value);
}

const hour = 3600000;
const sleepTags = new Set(["asleep", "asleep unspecified", "unspecified", "core", "deep", "rem"]);
const hae = {
  step_count: ["steps", { count: 1 }],
  walking_running_distance: ["distance_km", { km: 1, mi: 1.609344, m: 0.001 }],
  active_energy: ["active_kcal", { kcal: 1, kj: 1 / 4.184 }],
  weight_body_mass: ["weight_kg", { kg: 1, lb: 0.45359237 }],
  body_mass: ["weight_kg", { kg: 1, lb: 0.45359237 }],
} satisfies Record<string, [Field, Record<string, number>]>;

export function parseIngest(input: unknown): { days: Day[]; warnings: string[] } {
  const days = new Map<string, Day>();
  const seen = new Set<string>();
  const warnings = new Set<string>();
  const incomplete = new Set<string>();
  const sleep = new Map<string, [number, number][]>();
  let since: ReturnType<typeof timestamp> | undefined;
  let firstSegmentDay: string | undefined;

  function set(date: string, field: Field, raw: unknown, localized = false) {
    if (empty(raw)) return;
    seen.add(date);
    let value: string | number;
    if (field === "sleep_raw" || field === "notes") {
      if (typeof raw !== "string" || raw.length > (field === "notes" ? 1000 : 2000)) return invalid();
      value = raw;
    } else {
      value = number(raw, localized);
      const [min, max] = numericFields[field];
      if (value < min || value > max || (field === "steps" && !Number.isInteger(value))) return invalid();
    }
    const day = days.get(date) ?? { date };
    if (day[field] !== undefined && day[field] !== value) throw new InputError(`conflicting_${field}_${date}`);
    day[field] = value;
    days.set(date, day);
  }

  function segment(startValue: unknown, endValue: unknown, label: unknown) {
    const start = timestamp(startValue);
    const end = timestamp(endValue);
    if (end.time <= start.time || end.time - start.time > 24 * hour) return invalid();
    const boundary = new Date(end.wall + 6 * hour);
    const date = boundary.toISOString().slice(0, 10);
    if (!validDate(date)) return invalid();
    boundary.setUTCHours(0, 0, 0, 0);
    seen.add(date);
    if (!firstSegmentDay || date < firstSegmentDay) firstSegmentDay = date;
    const firstFullBoundary = boundary.getTime() - 6 * hour;
    const tag = typeof label === "string" ? label.trim().toLowerCase() : "";
    if (since && firstFullBoundary < since.wall) incomplete.add(date);
    if (tag === "in bed" || tag === "inbed" || tag === "awake") return;
    if (!sleepTags.has(tag)) {
      warnings.add("unknown_sleep_stage");
      incomplete.add(date);
      return;
    }
    const ranges = sleep.get(date) ?? [];
    ranges.push([start.time, end.time]);
    sleep.set(date, ranges);
  }

  const root = typeof input === "object" && input !== null && !Array.isArray(input) ? object(input) : {};
  if ("lines" in root) {
    if (typeof root.lines !== "string") return invalid();
    input = root.lines;
  }
  if (typeof input === "string") {
    const lines = input.split(/\r?\n/).filter(line => line.trim());
    for (const line of lines.filter(line => line.startsWith("since|"))) {
      if (since) return invalid();
      since = timestamp(line.slice(6).trim());
    }
    for (const line of lines) {
      const [field, date, ...value] = line.split("|");
      if (field === "since") continue;
      if (field === "sleep" && value.length === 3) segment(date, value[0], value[1]);
      else if (fields.includes(field as Field) && value.length && (field === "notes" || value.length === 1)) {
        set(lineDay(date), field as Field, value.join("|"), true);
      } else return invalid();
    }
  } else if ("data" in root) {
    const { metrics } = object(root.data);
    if (!Array.isArray(metrics)) return invalid();
    for (const metric of metrics) {
      const { name, units, data } = object(metric);
      if (typeof name !== "string" || !Array.isArray(data)) return invalid();
      const key = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_");
      if (key === "sleep_analysis") {
        if (!["hr", "h", "hours"].includes(String(units).toLowerCase())) return invalid();
        for (const entry of data) {
          const sample = object(entry);
          if ("totalSleep" in sample) {
            const date = sourceDay(sample.date);
            set(date, "sleep_hours", sample.totalSleep);
            const stages = Object.fromEntries(["asleep", "core", "deep", "rem", "awake", "inBed"]
              .filter(stage => !empty(sample[stage])).map(stage => [stage, number(sample[stage])]));
            if (!empty(sample.totalSleep) && Object.keys(stages).length) set(date, "sleep_raw", JSON.stringify(stages));
          } else {
            const start = sample.startDate ?? sample.start ?? sample.date;
            const end = sample.endDate ?? sample.end;
            segment(start, end, sample.value);
          }
        }
      } else if (Object.hasOwn(hae, key)) {
        const [field, conversions]: [Field, Record<string, number>] = hae[key as keyof typeof hae];
        const unit = String(units).toLowerCase();
        if (!Object.hasOwn(conversions, unit)) return invalid();
        for (const entry of data) {
          const sample = object(entry);
          if (!empty(sample.qty)) {
            const value = Number((number(sample.qty) * conversions[unit]).toPrecision(12));
            set(sourceDay(sample.date), field, value);
          }
        }
      }
    }
  } else {
    const entries = "days" in root ? root.days : Array.isArray(input) ? input : [input];
    if (!Array.isArray(entries)) return invalid();
    for (const entry of entries) {
      const row = object(entry);
      const date = sourceDay(row.date);
      seen.add(date);
      for (const field of fields) set(date, field, row[field]);
    }
  }

  if (firstSegmentDay && !since) incomplete.add(firstSegmentDay);
  if (incomplete.size) warnings.add("incomplete_sleep_day");
  for (const [date, ranges] of sleep) {
    if (incomplete.has(date)) continue;
    if (days.get(date)?.sleep_hours !== undefined) return invalid();
    ranges.sort(([a], [b]) => a - b);
    let total = 0;
    let lastEnd = -Infinity;
    for (const [start, end] of ranges) {
      total += Math.max(0, end - Math.max(start, lastEnd));
      lastEnd = Math.max(lastEnd, end);
    }
    set(date, "sleep_hours", total / hour);
    set(date, "sleep_raw", JSON.stringify({ method: "interval_union" }));
  }
  if (seen.size > 40) throw new InputError("too_many_days");
  return { days: [...days.values()], warnings: [...warnings] };
}
