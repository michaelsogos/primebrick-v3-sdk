import { describe, it, expect } from "vitest";
import {
  assertWithinMeshRetentionEnvelope,
  MESH_RETENTION_FLOOR_SECS,
  MESH_RETENTION_CAP_SECS,
  WORK_STREAM_DEFAULT_MAX_AGE_SECS,
} from "../nats-client.js";

/**
 * The ratified mesh retention envelope (WP-C): every declared staleness
 * horizon must live inside [floor 1h, cap 7d] — loud rejection outside,
 * never a silent clamp. The factory-level birth proof lives in the live
 * end-user spec (workspace wpc-retention-trigger W5); these tests pin the
 * validation contract itself.
 */
describe("mesh retention envelope", () => {
  it("the ratified constants pin the envelope — floor 1h, cap 7d, work default 72h", () => {
    expect(MESH_RETENTION_FLOOR_SECS).toBe(3600);
    expect(MESH_RETENTION_CAP_SECS).toBe(7 * 24 * 3600);
    expect(WORK_STREAM_DEFAULT_MAX_AGE_SECS).toBe(72 * 3600);
    // the default must itself live inside the envelope — a contract that
    // violates itself is born broken
    expect(WORK_STREAM_DEFAULT_MAX_AGE_SECS).toBeGreaterThanOrEqual(MESH_RETENTION_FLOOR_SECS);
    expect(WORK_STREAM_DEFAULT_MAX_AGE_SECS).toBeLessThanOrEqual(MESH_RETENTION_CAP_SECS);
  });

  it("accepts the boundary values exactly — floor and cap inclusive", () => {
    expect(() => assertWithinMeshRetentionEnvelope(MESH_RETENTION_FLOOR_SECS, "test")).not.toThrow();
    expect(() => assertWithinMeshRetentionEnvelope(MESH_RETENTION_CAP_SECS, "test")).not.toThrow();
    expect(() => assertWithinMeshRetentionEnvelope(72 * 3600, "test")).not.toThrow();
  });

  it("rejects below-floor declarations loudly", () => {
    expect(() => assertWithinMeshRetentionEnvelope(MESH_RETENTION_FLOOR_SECS - 1, "route x.y")).toThrow(
      /outside the ratified mesh retention envelope/,
    );
    expect(() => assertWithinMeshRetentionEnvelope(0, "route x.y")).toThrow(/retention is a platform contract/);
  });

  it("rejects above-cap declarations loudly — eternity by the backdoor", () => {
    expect(() => assertWithinMeshRetentionEnvelope(MESH_RETENTION_CAP_SECS + 1, "route x.y")).toThrow(
      /outside the ratified mesh retention envelope/,
    );
    expect(() => assertWithinMeshRetentionEnvelope(Number.MAX_SAFE_INTEGER, "route x.y")).toThrow();
  });

  it("rejects non-finite declarations", () => {
    expect(() => assertWithinMeshRetentionEnvelope(NaN, "route x.y")).toThrow();
    expect(() => assertWithinMeshRetentionEnvelope(Infinity, "route x.y")).toThrow();
  });
});
