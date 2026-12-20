/**
 * TOC-7c — nats-client.mdx jetstreamSubscribe chapter contract guard.
 *
 * End-user result: a developer reading the dev-guide finds the FULL
 * durable-consumer contract — the machinery that TOC-1/2/6 built. The doc
 * is the source of truth for how things work; a chapter that omits the
 * dedupe lease, terminal classification, exhaustion, or the fire_attempts
 * result contract teaches a consumer to use the transport wrong.
 *
 * This guard pins the chapter's required sections so the contract can
 * never silently rot out of the docs again (it was missing entirely
 * before TOC-7c — that absence is the bug this spec encodes).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const mdx = () =>
  readFileSync(join(here, "../../../docs/dev-guide/nats-client.mdx"), "utf8");

describe("nats-client.mdx — jetstreamSubscribe chapter (TOC-7c)", () => {
  it("has a JetStream durable-consumer section", () => {
    expect(mdx()).toMatch(/^## JetStream/m);
  });
  it("documents the dedupe lease — states, tuning, compare-and-delete", () => {
    const doc = mdx();
    expect(doc).toContain("DONE");
    expect(doc).toMatch(/30_?000|30 seconds|30s lease/);
    expect(doc).toContain("compare-and-delete");
  });
  it("documents terminal classification — plaintext rejection and isTerminal", () => {
    const doc = mdx();
    expect(doc).toContain("isTerminal");
    expect(doc).toContain("MessagePlaintextRejectedError");
  });
  it("documents delivery exhaustion — MESSAGE_DELIVERY_EXHAUSTED on last delivery", () => {
    const doc = mdx();
    expect(doc).toContain("MESSAGE_DELIVERY_EXHAUSTED");
    expect(doc).toContain("maxDeliver");
  });
  it("documents consumer config convergence — in-place, never delete/recreate", () => {
    const doc = mdx();
    expect(doc).toMatch(/convergence|reconciled/i);
    expect(doc).toMatch(/never delete|never recreated|never deleted/);
  });
  it("documents the fire_attempts result contract — attempts of the fire, 1-based", () => {
    const doc = mdx();
    expect(doc).toContain("fire_attempts");
  });
});
