import { fetch } from "undici";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pricesOverridePath, pricesMetaPath } from "../db/paths.js";
import { canonicalModelId } from "./loader.js";
import { log } from "../log.js";
import type { ModelPrice, PriceTable } from "./types.js";

export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const TTL_MS = 24 * 60 * 60 * 1000;

/** A single model entry in LiteLLM's pricing JSON (costs are per-token USD). */
export interface LiteLlmEntry {
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_creation_input_token_cost?: number;
  cache_read_input_token_cost?: number;
  litellm_provider?: string;
}

export type LiteLlmData = Record<string, LiteLlmEntry>;

export interface PriceUpdateResult {
  updated: string[];
  stillUnknown: string[];
  fetched: boolean;
}

interface PricesMeta {
  last_fetch_ts: string;
  attempted: string[];
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Convert a LiteLLM per-token entry to a per-MTok ModelPrice, or null if it lacks core costs. */
export function mapLiteLlmEntry(e: LiteLlmEntry): ModelPrice | null {
  const inPerTok = e.input_cost_per_token;
  const outPerTok = e.output_cost_per_token;
  if (typeof inPerTok !== "number" || !Number.isFinite(inPerTok)) return null;
  if (typeof outPerTok !== "number" || !Number.isFinite(outPerTok)) return null;

  const input = round6(inPerTok * 1e6);
  const output = round6(outPerTok * 1e6);

  const cwPerTok = e.cache_creation_input_token_cost;
  const crPerTok = e.cache_read_input_token_cost;
  const cache_write =
    typeof cwPerTok === "number" && Number.isFinite(cwPerTok)
      ? round6(cwPerTok * 1e6)
      : round6(input * 1.25);
  const cache_read =
    typeof crPerTok === "number" && Number.isFinite(crPerTok)
      ? round6(crPerTok * 1e6)
      : round6(input * 0.1);

  return { input, output, cache_write, cache_read };
}

/** Look up pricing for a model id, trying raw, canonical, and anthropic/-prefixed keys. */
export function findLiteLlmPrice(data: LiteLlmData, modelId: string): ModelPrice | null {
  const canon = canonicalModelId(modelId);
  const candidates = [modelId, canon, `anthropic/${modelId}`, `anthropic/${canon}`];
  for (const key of candidates) {
    const entry = data[key];
    if (entry) {
      const mapped = mapLiteLlmEntry(entry);
      if (mapped) return mapped;
    }
  }
  return null;
}

export async function fetchLiteLlmJson(timeoutMs = 10_000): Promise<LiteLlmData> {
  const res = await fetch(LITELLM_PRICES_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`litellm HTTP ${res.status.toString()}`);
  return (await res.json()) as LiteLlmData;
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, path);
}

/**
 * Resolve pricing for the given (canonicalized) model ids via LiteLLM and persist
 * any newly-found prices into the user override file. Never throws — fetch
 * failures degrade to a warning so ingest is never blocked offline. User-authored
 * override entries always win and are never rewritten.
 */
export async function updatePricesForModels(
  models: string[],
  opts: {
    fetchJson?: () => Promise<LiteLlmData>;
    force?: boolean;
    overridePath?: string;
    metaPath?: string;
  } = {},
): Promise<PriceUpdateResult> {
  const overridePath = opts.overridePath ?? pricesOverridePath();
  const metaPath = opts.metaPath ?? pricesMetaPath();
  const wanted = [...new Set(models.map(canonicalModelId))];
  if (wanted.length === 0) return { updated: [], stillUnknown: [], fetched: false };

  const meta = await readJsonFile<PricesMeta>(metaPath);
  if (!opts.force && meta) {
    const fresh = Date.now() - Date.parse(meta.last_fetch_ts) < TTL_MS;
    const attempted = new Set(meta.attempted);
    const allSeen = wanted.every((m) => attempted.has(m));
    if (fresh && allSeen) {
      return { updated: [], stillUnknown: wanted, fetched: false };
    }
  }

  let data: LiteLlmData;
  try {
    data = await (opts.fetchJson ?? fetchLiteLlmJson)();
  } catch (e) {
    log.warn("litellm.fetch_failed", { error: String(e) });
    return { updated: [], stillUnknown: wanted, fetched: false };
  }

  const existing = (await readJsonFile<PriceTable>(overridePath)) ?? {};
  const found: PriceTable = {};
  const updated: string[] = [];
  const stillUnknown: string[] = [];

  for (const model of wanted) {
    if (existing[model]) continue; // user entry wins — leave it alone
    const price = findLiteLlmPrice(data, model);
    if (price) {
      found[model] = price;
      updated.push(model);
    } else {
      stillUnknown.push(model);
    }
  }

  if (updated.length > 0) {
    // User entries win: spread existing last so it overrides any found key.
    await writeJsonAtomic(overridePath, { ...found, ...existing });
  }

  const attemptedNext = [...new Set([...(meta?.attempted ?? []), ...wanted])].sort();
  await writeJsonAtomic(metaPath, {
    last_fetch_ts: new Date().toISOString(),
    attempted: attemptedNext,
  });

  return { updated, stillUnknown, fetched: true };
}
