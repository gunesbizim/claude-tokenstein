import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  mapLiteLlmEntry,
  findLiteLlmPrice,
  updatePricesForModels,
  type LiteLlmData,
} from "../../src/pricing/litellm.js";
import type { PriceTable } from "../../src/pricing/types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "../fixtures/litellm/model_prices.json");

let data: LiteLlmData;
let tmp: string;
let overridePath: string;
let metaPath: string;

beforeEach(async () => {
  data = JSON.parse(await readFile(FIXTURE, "utf8")) as LiteLlmData;
  tmp = await mkdtemp(join(tmpdir(), "tokenstein-litellm-"));
  overridePath = join(tmp, "prices.json");
  metaPath = join(tmp, "prices-meta.json");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("mapLiteLlmEntry", () => {
  it("converts per-token costs to per-MTok", () => {
    const p = mapLiteLlmEntry(data["claude-opus-4-8"]!);
    expect(p).toEqual({ input: 5, output: 25, cache_write: 6.25, cache_read: 0.5 });
  });

  it("falls back to 1.25x / 0.1x when cache fields are missing", () => {
    const p = mapLiteLlmEntry(data["anthropic/claude-fable-5"]!);
    expect(p).toEqual({ input: 10, output: 50, cache_write: 12.5, cache_read: 1 });
  });

  it("returns null when output cost is missing", () => {
    expect(mapLiteLlmEntry(data["broken-no-output"]!)).toBeNull();
  });

  it("returns null when input cost is non-finite", () => {
    expect(mapLiteLlmEntry({ input_cost_per_token: NaN, output_cost_per_token: 1 })).toBeNull();
  });
});

describe("findLiteLlmPrice", () => {
  it("matches an exact key", () => {
    expect(findLiteLlmPrice(data, "claude-opus-4-8")?.input).toBe(5);
  });

  it("matches via the anthropic/ prefix and canonical (date-stripped) id", () => {
    const p = findLiteLlmPrice(data, "claude-fable-5-20260601");
    expect(p).toEqual({ input: 10, output: 50, cache_write: 12.5, cache_read: 1 });
  });

  it("returns null for a model absent from the table", () => {
    expect(findLiteLlmPrice(data, "claude-unknown-9")).toBeNull();
  });
});

describe("updatePricesForModels", () => {
  it("writes newly-found prices to the override file", async () => {
    const result = await updatePricesForModels(["claude-opus-4-8"], {
      fetchJson: () => Promise.resolve(data),
      force: true,
      overridePath,
      metaPath,
    });
    expect(result.fetched).toBe(true);
    expect(result.updated).toEqual(["claude-opus-4-8"]);
    expect(result.stillUnknown).toEqual([]);

    const written = JSON.parse(await readFile(overridePath, "utf8")) as PriceTable;
    expect(written["claude-opus-4-8"]?.input).toBe(5);
  });

  it("preserves a pre-existing user override entry", async () => {
    const userEntry = { input: 1, output: 2, cache_write: 3, cache_read: 4 };
    await writeFile(overridePath, JSON.stringify({ "claude-opus-4-8": userEntry }));

    const result = await updatePricesForModels(["claude-opus-4-8"], {
      fetchJson: () => Promise.resolve(data),
      force: true,
      overridePath,
      metaPath,
    });
    // The user already priced this model — it is neither re-fetched nor overwritten.
    expect(result.updated).toEqual([]);

    const written = JSON.parse(await readFile(overridePath, "utf8")) as PriceTable;
    expect(written["claude-opus-4-8"]).toEqual(userEntry);
  });

  it("degrades gracefully when the fetch throws", async () => {
    const result = await updatePricesForModels(["claude-opus-4-8"], {
      fetchJson: () => Promise.reject(new Error("offline")),
      force: true,
      overridePath,
      metaPath,
    });
    expect(result.fetched).toBe(false);
    expect(result.updated).toEqual([]);
    expect(result.stillUnknown).toEqual(["claude-opus-4-8"]);
  });

  it("reports models with no LiteLLM pricing as stillUnknown", async () => {
    const result = await updatePricesForModels(["claude-made-up-7"], {
      fetchJson: () => Promise.resolve(data),
      force: true,
      overridePath,
      metaPath,
    });
    expect(result.updated).toEqual([]);
    expect(result.stillUnknown).toEqual(["claude-made-up-7"]);
  });

  it("skips the fetch when the TTL is fresh and the model was already attempted", async () => {
    let calls = 0;
    const fetchJson = () => {
      calls++;
      return Promise.resolve(data);
    };
    await updatePricesForModels(["claude-opus-4-8"], { fetchJson, overridePath, metaPath });
    expect(calls).toBe(1);
    // Second call: meta is fresh and the model is recorded → no network.
    const second = await updatePricesForModels(["claude-opus-4-8"], { fetchJson, overridePath, metaPath });
    expect(calls).toBe(1);
    expect(second.fetched).toBe(false);
  });

  it("force bypasses the TTL skip", async () => {
    let calls = 0;
    const fetchJson = () => {
      calls++;
      return Promise.resolve(data);
    };
    await updatePricesForModels(["claude-opus-4-8"], { fetchJson, overridePath, metaPath });
    await updatePricesForModels(["claude-opus-4-8"], { fetchJson, force: true, overridePath, metaPath });
    expect(calls).toBe(2);
  });

  it("bypasses the TTL when a never-seen model appears", async () => {
    let calls = 0;
    const fetchJson = () => {
      calls++;
      return Promise.resolve(data);
    };
    await updatePricesForModels(["claude-opus-4-8"], { fetchJson, overridePath, metaPath });
    // New model not in meta.attempted → fetch even though TTL is fresh.
    await updatePricesForModels(["claude-fable-5"], { fetchJson, overridePath, metaPath });
    expect(calls).toBe(2);
  });
});
