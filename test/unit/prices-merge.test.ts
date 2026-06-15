import { describe, it, expect } from "vitest";
import { canonicalModelId, priceFor, fallbackPrice, resolvePrice } from "../../src/pricing/loader.js";
import type { PriceTable } from "../../src/pricing/types.js";

const TABLE: PriceTable = {
  "claude-opus-4-8": { input: 5, output: 25, cache_write: 6.25, cache_read: 0.5 },
  "claude-opus-4-7": { input: 5, output: 25, cache_write: 6.25, cache_read: 0.5 },
  "claude-sonnet-4-6": { input: 3, output: 15, cache_write: 3.75, cache_read: 0.3 },
};

describe("canonicalModelId", () => {
  it("strips 8-digit date suffix", () => {
    expect(canonicalModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  });

  it("passes through already-canonical ids", () => {
    expect(canonicalModelId("claude-opus-4-7")).toBe("claude-opus-4-7");
  });

  it("resolves known alias", () => {
    expect(canonicalModelId("claude-opus-latest")).toBe("claude-opus-4-8");
  });

  it("passes through claude-fable-5 unchanged", () => {
    expect(canonicalModelId("claude-fable-5")).toBe("claude-fable-5");
  });

  it("strips date suffix from a fable-5 snapshot", () => {
    expect(canonicalModelId("claude-fable-5-20260601")).toBe("claude-fable-5");
  });
});

describe("priceFor", () => {
  it("finds price for known model", () => {
    const p = priceFor(TABLE, "claude-opus-4-7");
    expect(p?.input).toBe(5);
  });

  it("returns null for unknown model", () => {
    expect(priceFor(TABLE, "claude-unknown-99")).toBeNull();
  });

  it("resolves via canonical alias before lookup", () => {
    const p = priceFor(TABLE, "claude-opus-latest");
    expect(p?.input).toBe(5);
  });
});

describe("fallbackPrice", () => {
  it("defaults to $10 in / $50 out per MTok for non-opus models", () => {
    const p = fallbackPrice("claude-fable-9");
    expect(p.input).toBe(10);
    expect(p.output).toBe(50);
    expect(p.cache_write).toBeCloseTo(12.5);
    expect(p.cache_read).toBeCloseTo(1.0);
  });

  it("halves the rate for opus models", () => {
    const p = fallbackPrice("claude-opus-9-9");
    expect(p.input).toBe(5);
    expect(p.output).toBe(25);
    expect(p.cache_write).toBeCloseTo(6.25);
    expect(p.cache_read).toBeCloseTo(0.5);
  });

  it("detects opus via canonical id with date suffix", () => {
    expect(fallbackPrice("claude-opus-9-9-20990101").input).toBe(5);
  });
});

describe("resolvePrice", () => {
  it("returns the table entry when present", () => {
    expect(resolvePrice(TABLE, "claude-opus-4-7").input).toBe(5);
  });

  it("falls back when the model is missing from the table", () => {
    const p = resolvePrice(TABLE, "claude-brandnew-1");
    expect(p.input).toBe(10);
    expect(p.output).toBe(50);
  });
});
