import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { average, numericFields, watchFields, shift, validDate, type Day, type Row } from "./db";

const dateSchema = z.string().refine(validDate, "Invalid calendar date");
const daysSchema = (minimum: number, maximum: number) =>
  z.number().int().min(minimum).max(maximum).default(Math.min(7, maximum));
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

interface McpData {
  today: () => string;
  read: (end: string, days: number) => Promise<Row[]>;
  write: (days: Day[]) => Promise<number>;
  hostedRetention?: number;
}

export function handleMcp(request: Request, data: McpData) {
  const hosted = data.hostedRetention !== undefined;
  const trendDays = hosted ? Math.floor(data.hostedRetention! / 2) : 90;
  return createMcpHandler(() => {
    const server = new McpServer({ name: "apple-health-mcp", version: "1.0.0" });
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    server.registerTool("get_health_summary", {
      description: "Read recent daily rows, activity, sleep and Watch averages, and latest weight and VO₂ max.",
      inputSchema: z.object({ days: daysSchema(1, data.hostedRetention ?? 90) }), annotations: readOnly,
    }, async ({ days }) => {
      const rows = await data.read(data.today(), days);
      const latestVo2 = rows.find(row => row.vo2_max !== null);
      return result({
        rows, days_with_data: rows.length,
        averages: Object.fromEntries((["steps", "distance_km", "sleep_hours", "active_kcal", ...watchFields] as const)
          .map(field => [field, average(rows, field)])),
        latest_vo2_max: latestVo2?.vo2_max ?? null,
        latest_vo2_max_date: latestVo2?.date ?? null,
        latest_weight: rows.find(row => row.weight_kg !== null)?.weight_kg ?? null,
      });
    });
    server.registerTool("get_daily_metrics", {
      description: "Read one source-local calendar day.", inputSchema: z.object({ date: dateSchema }), annotations: readOnly,
    }, async ({ date }) => result((await data.read(date, 1))[0] ?? null));
    server.registerTool("get_trends", {
      description: "Compare the last N calendar days with the preceding N calendar days.",
      inputSchema: z.object({ days: trendDays < 2 ? z.never().optional() : daysSchema(2, trendDays) }), annotations: readOnly,
    }, async ({ days }) => {
      if (days === undefined) return { ...result({ error: "invalid_days" }), isError: true };
      const end = data.today();
      const previousEnd = shift(end, -days);
      const rows = await data.read(end, days * 2);
      const recent = rows.filter(row => row.date > previousEnd);
      const previous = rows.filter(row => row.date <= previousEnd);
      return result(Object.fromEntries((Object.keys(numericFields) as (keyof typeof numericFields)[]).map(field => {
        const current = average(recent, field);
        const prior = average(previous, field);
        const difference = current.average === null || prior.average === null ? null : current.average - prior.average;
        return [field, { current, previous: prior, difference,
          percent: difference !== null && prior.average ? difference / prior.average * 100 : null }];
      })));
    });
    server.registerTool("log_weight", {
      description: hosted ? "Set weight in kilograms for one UTC calendar day." : "Set weight in kilograms and optionally a note for one day.",
      inputSchema: z.object({ weight_kg: z.number().min(1).max(500), date: dateSchema.optional(), note: (hosted ? z.never() : z.string().max(1000)).optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ weight_kg, date = data.today(), note }) => {
      await data.write([{ date, weight_kg, notes: note?.trim() ? note : undefined }]);
      return result({ ok: true, date });
    });
    return server;
  }, { maxRequestBodySize: 256 * 1024 }).fetch(request);
}
