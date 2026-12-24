import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { CLAIM_KINDS, DEFAULT_DREAMING_CONFIG } from "@whimsync/core";
import { MAX_CHUNK_CHARS } from "../import/long";
import { createSessionRetriever, liveClaims } from "../src/dream/retriever";
import {
  loadAllSessions,
  SESSION_NOW,
  selectSessions,
  validateSession,
} from "../src/dream/sessions";
import { MUTATION_ACTIONS } from "../src/fixtures";

const dir = join(import.meta.dir, "..", "fixtures", "sessions");
const all = loadAllSessions(dir);
const prod = selectSessions(all, { tags: ["prod"] });
const families = ["assistant", "chat", "transcript", "docs", "traps"].map((name) => `prod-${name}`);

// In source order, how many gold claims does each signal chunk contribute?
// Retractions and the superseded venue are meaningful even without a new final claim.
const counts: Record<string, number[]> = {
  studio: [1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1],
  garden: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  distance: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  proofs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  dispatch: [1, 1, 1, 0, 1, 1, 1, 1, 1, 1],
  choir: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  ferry: [8, 9, 9, 6, 6, 6, 6, 6, 6],
  museum: [8, 9, 8],
  workshop: [8, 9, 9],
  runbook: [2, 2, 1, 2, 2, 2, 1],
  spec: [1, 2, 2, 2, 2, 2, 1, 2],
  mail: [2, 2, 2, 2, 2, 2],
  empty: [],
  attribution: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  clock: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  revisions: [0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
};

describe("prod-v1 dreaming corpus", () => {
  test("whole-directory discovery, isolated tags and one smoke case per family", () => {
    expect(SESSION_NOW.toISOString()).toBe("2026-06-01T12:00:00.000Z");
    expect(MAX_CHUNK_CHARS).toBe(1200);
    expect(prod.length).toBe(16);
    expect(selectSessions(all, { tags: ["long"] })).toHaveLength(23);
    expect(selectSessions(all, { tags: ["prod-min"] })).toHaveLength(5);
    expect(
      readdirSync(dir)
        .filter((f) => f.startsWith("prod-") && f.endsWith(".json"))
        .sort(),
    ).toEqual(families.map((f) => f + ".json").sort());
    const seen = new Set(
      all
        .filter((s) => !s.tags.includes("prod"))
        .flatMap((s) => [s.id, ...s.priorClaims.map((p) => p.id)]),
    );
    for (const family of families) {
      const file = loadAllSessions(join(dir, family + ".json"));
      expect(file).toHaveLength(family === "prod-traps" ? 4 : 3);
      expect(file.filter((s) => s.tags.includes("prod-min"))).toHaveLength(1);
      for (const s of file) {
        expect(validateSession(s)).toEqual([]);
        expect(s.tags).toEqual([
          "prod",
          family,
          ...(s.tags.includes("prod-min") ? ["prod-min"] : []),
        ]);
        for (const id of [s.id, ...s.priorClaims.map((p) => p.id)]) {
          expect(seen.has(id), id).toBe(false);
          seen.add(id);
        }
      }
    }
  });

  test("budget, batch boundaries, all kinds, TTL and mutation actions", () => {
    const chunks = prod.flatMap((s) => s.chunks);
    const claims = prod.flatMap((s) => s.expected.claims);
    expect(chunks.length).toBeGreaterThanOrEqual(200);
    expect(chunks.length).toBeLessThanOrEqual(320);
    expect(claims.length).toBeGreaterThanOrEqual(180);
    expect(claims.length).toBeLessThanOrEqual(260);
    expect(prod.filter((s) => s.chunks.length > 25).length).toBeGreaterThanOrEqual(3);
    for (const value of [true, false])
      expect(chunks.filter((c) => c.signal === value).length).toBeGreaterThan(50);
    for (const kind of CLAIM_KINDS)
      expect(claims.filter((c) => c.kind === kind).length).toBeGreaterThanOrEqual(20);
    for (const action of MUTATION_ACTIONS)
      expect(
        prod.flatMap((s) => s.expected.mutations).filter((m) => m.action === action).length,
      ).toBeGreaterThanOrEqual(3);
    expect(claims.filter((c) => c.temporary).length).toBeGreaterThanOrEqual(15);
    expect(prod.some((s) => s.tags.includes("prod-transcript") && s.chunks.length > 8)).toBe(true);
  });

  for (const s of prod) {
    test(s.id + " labels and source anchors", () => {
      const { claims, entities, mutations } = s.expected;
      const map = counts[s.id.slice(5)]!;
      const signals = s.chunks.filter((c) => c.signal);
      expect(map).toHaveLength(signals.length);
      for (const c of s.chunks) {
        expect(typeof c.signal).toBe("boolean");
        expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
        if (s.tags.includes("prod-transcript")) expect(c.text.length).toBeGreaterThanOrEqual(1000);
        if (c.text.startsWith("Assistant:")) expect(c.signal).toBe(false);
      }
      if (!signals.length) {
        expect(s.id).toBe("prod-empty");
        expect(mutations).toEqual([]);
        expect(entities).toEqual([]);
      }
      let index = 0;
      for (const [i, n] of map.entries()) {
        const source = signals[i]!.text;
        for (const claim of claims.slice(index, index + n)) {
          // Guard against changing one side of a quantity, identifier or timestamp.
          for (const token of claim.content.match(/\d+(?:[.:]\d+)?/g) ?? []) {
            expect(source.match(/\d+(?:[.:]\d+)?/g), claim.content).toContain(token);
          }
          if (claim.temporary !== undefined) {
            expect(claim.temporary).toBe(true);
            expect(claim.content).toMatch(/June \d+, 2026/);
            expect(claim.content).toMatch(/\d\d:\d\d UTC/);
          }
        }
        index += n;
      }
      expect(index).toBe(claims.length);
      expect(new Set(claims.map((c) => c.content.trim().toLowerCase())).size).toBe(claims.length);
      expect(entities).toBeDefined();
      const keys = new Set<string>();
      for (const e of entities ?? []) {
        expect(e.subject.trim()).toBeTruthy();
        expect(e.object.trim()).toBeTruthy();
        expect(e.predicate).toMatch(/^[a-z][a-z0-9_]*$/);
        keys.add([e.subject, e.predicate, e.object].join("|").toLowerCase());
      }
      expect(keys.size).toBe(entities?.length ?? 0);
    });
    if (!s.priorClaims.length) continue;
    test(s.id + " active targets and expiry through the offline retriever", async () => {
      const live = liveClaims(s);
      const active = new Set(live.map((p) => p.id));
      expect(live.length).toBeLessThan(s.priorClaims.length);
      expect(new Set(s.priorClaims.map((p) => p.content)).size).toBe(s.priorClaims.length);
      if (s.expected.mutations.length) {
        expect(live.length).toBeGreaterThanOrEqual(120);
        expect(live.some((p) => p.sameSource && (p.ageDays ?? 30) <= 2)).toBe(true);
        expect(live.some((p) => !p.sameSource && (p.ageDays ?? 0) > 30)).toBe(true);
        const targets = s.expected.mutations.map((m) => m.targetClaimId);
        expect(new Set(targets).size).toBe(targets.length);
        for (const id of targets) expect(active.has(id)).toBe(true);
      }
      const retrieve = createSessionRetriever(
        s,
        { ...DEFAULT_DREAMING_CONFIG.retrieval, topK: s.priorClaims.length },
        async (texts) => texts.map(() => [1, 0]),
      );
      const expired = s.priorClaims.filter((p) => !active.has(p.id));
      for (const p of expired)
        expect(Date.parse(p.forgetAfter!)).toBeLessThan(SESSION_NOW.getTime());
      expect(new Set((await retrieve(expired.map((p) => p.content))).map((c) => c.id))).toEqual(
        active,
      );
    });
  }
});
