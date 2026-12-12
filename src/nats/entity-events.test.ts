import { describe, expect, it } from "vitest";
import { ENTITY_EVENT_PAYLOAD_SCHEMA } from "./entity-events.js";

describe("entity events — schema:3 lifecycle payload contract", () => {
  it("declares entity_diff as write state and removes legacy write-state entity", () => {
    const props = ENTITY_EVENT_PAYLOAD_SCHEMA.properties as Record<string, any>;
    const envelope = (props.event as Record<string, any>).properties as Record<string, any>;

    expect(envelope.schema.const).toBe(3);
    expect(props.entity_diff).toBeDefined();
    expect(props.entity).toBeUndefined();
    expect(props.entity_diff.required).toEqual(["before", "after", "delta"]);
  });
});
