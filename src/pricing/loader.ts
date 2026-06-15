import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pricesOverridePath } from "../db/paths.js";
import type { ModelPrice, PriceTable } from "./types.js";

export type { ModelPrice, PriceTable };

export const MODEL_ALIASES: Record<string, string> = {
  "claude-opus-4-5-20250929": "claude-opus-4-5",
  "claude-sonnet-4-5-20250929": "claude-sonnet-4-5",
  "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  "claude-opus-latest": "claude-opus-4-8",
  "claude-sonnet-latest": "claude-sonnet-4-6",
  "claude-haiku-latest": "claude-haiku-4-5",
};

export function canonicalModelId(raw: string): string {
  const alias = MODEL_ALIASES[raw];
  if (alias) return alias;
  const m = /^(.+?)-(\d{8})$/.exec(raw);
  return m ? (m[1] ?? raw) : raw;
}

const warnedUnknown = new Set<string>();

/**
 * Last-resort pricing for a model that is neither in the bundled/override table
 * nor resolvable via the LiteLLM API. Defaults to $10/MTok in, $50/MTok out
 * (cache_write 1.25x input, cache_read 0.1x input). Opus models bill at half
 * these rates. Keeps cost estimates non-zero for brand-new models.
 */
export function fallbackPrice(model: string): ModelPrice {
  const isOpus = /opus/i.test(canonicalModelId(model));
  const input = isOpus ? 5.0 : 10.0;
  const output = isOpus ? 25.0 : 50.0;
  return {
    input,
    output,
    cache_write: input * 1.25,
    cache_read: input * 0.1,
  };
}

/**
 * Resolve pricing for a model, falling back to {@link fallbackPrice} when the
 * table has no entry. Unlike {@link priceFor}, this never returns null — use it
 * at cost-computation sites so unpriced models still produce an estimate.
 */
export function resolvePrice(table: PriceTable, model: string): ModelPrice {
  return priceFor(table, model) ?? fallbackPrice(model);
}

export function priceFor(table: PriceTable, model: string): ModelPrice | null {
  const canon = canonicalModelId(model);
  const p = table[canon];
  if (!p) {
    if (!warnedUnknown.has(canon)) warnedUnknown.add(canon);
    return null;
  }
  return p;
}

/** Canonical model ids seen since the last clear that had no pricing. */
export function unknownModels(): string[] {
  return [...warnedUnknown].sort();
}

/** Reset the unknown-model tracker (long-lived processes call this per render). */
export function clearUnknownWarnings(): void {
  warnedUnknown.clear();
}

export async function loadPrices(): Promise<PriceTable> {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const bundled = JSON.parse(
    await readFile(join(HERE, "prices.json"), "utf8"),
  ) as PriceTable;
  let override: PriceTable = {};
  try {
    override = JSON.parse(await readFile(pricesOverridePath(), "utf8")) as PriceTable;
  } catch {
    /* no override file — fine */
  }
  return deepMerge(bundled, override);
}

function deepMerge(a: PriceTable, b: PriceTable): PriceTable {
  const out: PriceTable = { ...a };
  for (const k of Object.keys(b)) {
    const bVal = b[k];
    if (bVal) out[k] = { ...a[k], ...bVal };
  }
  return out;
}
