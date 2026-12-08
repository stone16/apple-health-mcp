import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { average, numericFields, watchFields, shift, today, validDate, windowRows, write, type Env } from "./db";

const dateSchema = z.string().refine(validDate, "Invalid calendar date");
const daysSchema = (minimum: number) => z.number().int().min(minimum).max(90).default(7);
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

export function handleMcp(request: Request, env: Env) {
  return createMcpHandler(() => {
    const server = new McpServer({ name: "apple-health-mcp", version: "1.0.0" });
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    server.registerTool("get_health_summary", {
      description: "Read recent daily rows, activity, sleep and Watch averages, and latest weight and VO₂ max.",
      inputSchema: z.object({ days: daysSchema(1) }), annotations: readOnly,
    }, async ({ days }) => {
      const rows = await windowRows(env.DB, today(env.TIMEZONE), days);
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
    }, async ({ date }) => result((await windowRows(env.DB, date, 1))[0] ?? null));
    server.registerTool("get_trends", {
      description: "Compare the last N calendar days with the preceding N calendar days.",
      inputSchema: z.object({ days: daysSchema(2) }), annotations: readOnly,
    }, async ({ days }) => {
      const end = today(env.TIMEZONE);
      const previousEnd = shift(end, -days);
      const rows = await windowRows(env.DB, end, days * 2);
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
      description: "Set weight in kilograms and optionally a note for one day.",
      inputSchema: z.object({ weight_kg: z.number().min(1).max(500), date: dateSchema.optional(), note: z.string().max(1000).optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ weight_kg, date = today(env.TIMEZONE), note }) => {
      await write(env.DB, [{ date, weight_kg, notes: note?.trim() ? note : undefined }]);
      return result({ ok: true, date });
    });
    return server;
  }, { maxRequestBodySize: 256 * 1024 }).fetch(request);
}
