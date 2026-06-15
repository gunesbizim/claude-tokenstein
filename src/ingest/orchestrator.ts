import type { DuckDBConnection } from "@duckdb/node-api";
import { globProjects } from "./walk.js";
import { ingestFile } from "./claude-code.js";
import { ingestAdminApi } from "./admin-api.js";
import type { IngestStats } from "./types.js";
import { log } from "../log.js";
import { loadPrices, priceFor, canonicalModelId } from "../pricing/loader.js";
import { updatePricesForModels } from "../pricing/litellm.js";
import type { PriceUpdateResult } from "../pricing/litellm.js";

/** Distinct ingested model ids (canonicalized) that have no entry in the price table. */
export async function detectUnknownModels(conn: DuckDBConnection): Promise<string[]> {
  const table = await loadPrices();
  const reader = await conn.runAndReadAll(
    "SELECT DISTINCT model FROM messages WHERE model IS NOT NULL",
  );
  const unknown = new Set<string>();
  for (const row of reader.getRowObjects()) {
    const model = String(row["model"]);
    if (priceFor(table, model) === null) unknown.add(canonicalModelId(model));
  }
  return [...unknown].sort();
}

export async function ingestClaudeCode(
  conn: DuckDBConnection,
  opts: { sinceLast?: boolean; dryRun?: boolean },
): Promise<IngestStats> {
  const start = Date.now();
  const total: IngestStats = {
    filesScanned: 0,
    filesSkipped: 0,
    linesRead: 0,
    messagesInserted: 0,
    promptsInserted: 0,
    skipped: { truncated: 0, noUsage: 0, parseError: 0 },
    durationMs: 0,
  };

  await conn.run(
    `INSERT INTO ingest_state (source, last_run_ts)
     VALUES ('claude_code', ?)
     ON CONFLICT (source) DO UPDATE SET last_run_ts=excluded.last_run_ts`,
    [new Date().toISOString()],
  );

  for await (const filePath of globProjects()) {
    total.filesScanned++;
    const fileStats = await ingestFile(conn, filePath, { ...(opts.dryRun !== undefined && { dryRun: opts.dryRun }) });
    if (fileStats.linesRead === 0 && fileStats.messagesInserted === 0) {
      total.filesSkipped++;
    }
    total.linesRead += fileStats.linesRead;
    total.messagesInserted += fileStats.messagesInserted;
    total.promptsInserted += fileStats.promptsInserted;
    total.skipped.truncated += fileStats.skipped.truncated;
    total.skipped.noUsage += fileStats.skipped.noUsage;
    total.skipped.parseError += fileStats.skipped.parseError;
  }

  if (!opts.dryRun && total.messagesInserted > 0) {
    await conn.run(
      `UPDATE ingest_state SET last_ingested_ts=? WHERE source='claude_code'`,
      [new Date().toISOString()],
    );
  }

  total.durationMs = Date.now() - start;
  return total;
}

export async function ingestAll(
  conn: DuckDBConnection,
  opts: {
    source: "claude_code" | "admin_api" | "all";
    dryRun?: boolean;
    adminApiKey?: string;
    lookbackDays?: number;
  },
): Promise<{
  claudeCode?: IngestStats;
  adminApi?: { messagesInserted: number; linesRead: number };
  priceUpdate?: PriceUpdateResult;
}> {
  const results: {
    claudeCode?: IngestStats;
    adminApi?: { messagesInserted: number; linesRead: number };
    priceUpdate?: PriceUpdateResult;
  } = {};

  if (opts.source === "claude_code" || opts.source === "all") {
    results.claudeCode = await ingestClaudeCode(conn, { ...(opts.dryRun !== undefined && { dryRun: opts.dryRun }) });
  }

  if (opts.source === "admin_api" || opts.source === "all") {
    if (!opts.adminApiKey) {
      log.warn("admin_api.skip", { reason: "no admin_api_key configured" });
    } else {
      results.adminApi = await ingestAdminApi(conn, {
        apiKey: opts.adminApiKey,
        lookbackDays: opts.lookbackDays ?? 30,
        ...(opts.dryRun !== undefined && { dryRun: opts.dryRun }),
      });
    }
  }

  if (!opts.dryRun) {
    try {
      const unknown = await detectUnknownModels(conn);
      if (unknown.length > 0) {
        results.priceUpdate = await updatePricesForModels(unknown);
      }
    } catch (e) {
      log.warn("price_update.failed", { error: String(e) });
    }
  }

  return results;
}
