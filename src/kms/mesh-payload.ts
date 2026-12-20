/**
 * Mesh rendezvous payload codec — the ONE shared shape between the writer
 * (the KMS service) and every reader (consumer boot-sync). Key material
 * travels ONLY inside this trusted substrate (Redis + service RAM copies);
 * fleet events never carry it (piece 1 doctrine — events are pull-triggers).
 *
 * Shape evolution (feature-field-security-fle D9.11): the legacy payload was
 * single-generation `{generation, root_material_b64}` — sufficient before
 * rotation existed, physically incapable of carrying the rotation window.
 * The canonical shape is now the multi-generation window:
 *
 *   { current_generation: 2, roots: { "1": "<b64>", "2": "<b64>" } }
 *
 * Readers tolerate BOTH shapes — the legacy decodes as a one-entry window —
 * because the rendezvous outlives any single deploy: a payload written by an
 * older writer must never corrupt a newer reader's boot. Writers produce
 * only the canonical shape.
 */

import { extJsonParse, extJsonStringify } from "../json/ext-json.js";

interface CanonicalPayload {
  current_generation: number;
  roots: Record<string, string>;
}

interface LegacyPayload {
  generation: number;
  root_material_b64: string;
}

const normalizeInt = (value: unknown): number => {
  const n = typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error("mesh rendezvous corrupt: generation is not a positive integer");
  }
  return n;
};

const decodeRoot = (b64: unknown): Buffer => {
  const root = Buffer.from(typeof b64 === "string" ? b64 : "", "base64");
  if (root.length !== 32) {
    throw new Error("mesh rendezvous corrupt: root material is not 32 bytes");
  }
  return root;
};

/** Encode the authoritative window — writer side (KMS). Every generation
 *  in-window travels; the current pointer is derived, never a second
 *  source of truth. */
export function encodeMeshWindow(entries: ReadonlyMap<number, Buffer>): string {
  if (entries.size === 0) {
    throw new Error("mesh window encode refused: an empty window is never a valid rendezvous — absence of the key is the empty state");
  }
  const roots: Record<string, string> = {};
  let current = 0;
  for (const [generation, material] of entries) {
    if (material.length !== 32) {
      throw new Error(`mesh window encode refused: generation ${generation} material is not 32 bytes`);
    }
    roots[String(generation)] = material.toString("base64");
    if (generation > current) current = generation;
  }
  const payload: CanonicalPayload = { current_generation: current, roots };
  return extJsonStringify(payload);
}

/** Decode the rendezvous into the window map — reader side (every consumer
 *  boot-sync AND the KMS boot adoption). Tolerant of the legacy single-
 *  generation shape; strict on corruption (a corrupt rendezvous is a
 *  fail-closed boot, never a guess). */
export function decodeMeshWindow(raw: string): Map<number, Buffer> {
  const parsed = extJsonParse<Partial<CanonicalPayload & LegacyPayload>>(raw);
  const window = new Map<number, Buffer>();
  if (parsed.roots !== null && typeof parsed.roots === "object") {
    for (const [generationKey, b64] of Object.entries(parsed.roots)) {
      const generation = normalizeInt(Number(generationKey));
      window.set(generation, decodeRoot(b64));
    }
    if (window.size === 0) {
      throw new Error("mesh rendezvous corrupt: canonical shape carries an empty window");
    }
    return window;
  }
  // legacy single-generation shape — decodes as a one-entry window.
  if (typeof parsed.root_material_b64 === "string" && parsed.generation !== undefined) {
    window.set(normalizeInt(parsed.generation), decodeRoot(parsed.root_material_b64));
    return window;
  }
  throw new Error("mesh rendezvous corrupt: neither canonical nor legacy shape recognized");
}
