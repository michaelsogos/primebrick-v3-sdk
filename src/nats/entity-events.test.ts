import { describe, expect, it, vi, beforeEach, afterEach } from "bun:test";
import { NatsClient } from "./nats-client.js";
import {
  deriveModuleEventsDecl,
  ENTITY_EVENT_PAYLOAD_SCHEMA,
  makeDomainEventEmitter,
  type DomainEventParser,
} from "./entity-events.js";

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

type HighValuePayload = {
  entity: { uuid: string; display_name: string };
  trigger: { amount: number };
};

const highValueParser: DomainEventParser<HighValuePayload> = {
  safeParse(input: unknown) {
    const value = input as HighValuePayload;
    if (typeof value?.trigger?.amount === "number" && Number.isFinite(value.trigger.amount) && typeof value?.entity?.uuid === "string") {
      return { success: true, data: value };
    }
    return { success: false, error: new Error("trigger.amount must be number and entity.uuid must be string") };
  },
};

const CRM_EVENT_SOURCES = {
  "events.crm.customer.on.high_value": {
    schema: highValueParser,
    payload_schema: {
      type: "object",
      required: ["entity", "trigger"],
      properties: {
        entity: { type: "object" },
        trigger: { type: "object" },
      },
    },
    label_key: "crm.events.high_value.label",
    description_key: "crm.events.high_value.desc",
    entity: { entity: "customer", table: "customers" },
  },
};

const validInput = {
  actor: "user-uuid",
  entity: { uuid: "customer-uuid" },
  headers: { "x-user-id": "user-uuid" },
  payload: {
    entity: { uuid: "customer-uuid", display_name: "Mario Rossi" },
    trigger: { amount: 125000 },
  },
} as const;

describe("makeDomainEventEmitter — governed semantic emission", () => {
  beforeEach(() => {
    vi.spyOn(NatsClient, "publish").mockResolvedValue(1n);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits a declared subject with composed schema:3 envelope and validated payload", async () => {
    const emitter = makeDomainEventEmitter({ serviceCode: "crm", events: CRM_EVENT_SOURCES });
    await emitter.emit("events.crm.customer.on.high_value", validInput);

    expect(NatsClient.publish).toHaveBeenCalledTimes(1);
    const [subject, wire, headers] = (NatsClient.publish as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(subject).toBe("events.crm.customer.on.high_value");
    expect(headers).toEqual(validInput.headers);
    expect((wire as any).event).toMatchObject({
      schema: 3,
      service: "crm",
      subject,
      emitted_by: "user-uuid",
      action: "high_value",
      entity: "customer",
      uuid: "customer-uuid",
    });
    expect((wire as any).entity.display_name).toBe("Mario Rossi");
    expect((wire as any).trigger.amount).toBe(125000);
  });

  it("closes vocabulary at compile time and rejects undeclared subjects at runtime before publish", async () => {
    const emitter = makeDomainEventEmitter({ serviceCode: "crm", events: CRM_EVENT_SOURCES });
    // @ts-expect-error -- undeclared subject is outside the source-map vocabulary
    void emitter.emit("events.crm.customer.on.unknown", validInput).catch(() => {});

    await expect((emitter.emit as any)("events.crm.customer.on.unknown", validInput)).rejects.toThrow(/unknown/);
    expect(NatsClient.publish).not.toHaveBeenCalled();
  });

  it("rejects malformed payloads before publish and makes wrong field types compile-time errors", async () => {
    const emitter = makeDomainEventEmitter({ serviceCode: "crm", events: CRM_EVENT_SOURCES });
    // @ts-expect-error -- trigger.amount must be numeric
    void emitter.emit("events.crm.customer.on.high_value", { ...validInput, payload: { ...validInput.payload, trigger: { amount: "125000" } } }).catch(() => {});

    await expect(
      emitter.emit("events.crm.customer.on.high_value", {
        ...validInput,
        payload: { ...validInput.payload, trigger: { amount: Number.NaN } },
      }),
    ).rejects.toThrow(/trigger\.amount/);
    expect(NatsClient.publish).not.toHaveBeenCalled();
  });

  it("derives the registry declaration by composing the platform envelope around domain content", () => {
    const decl = deriveModuleEventsDecl(CRM_EVENT_SOURCES);
    expect(decl.emits).toHaveLength(1);
    const emit = decl.emits![0]!;
    expect(emit.subject).toBe("events.crm.customer.on.high_value");
    expect(emit.entity).toEqual({ entity: "customer", table: "customers" });
    const schema = emit.payload_schema as any;
    expect(schema.required).toContain("event");
    expect(schema.required).toContain("entity");
    expect(schema.properties.event.properties.schema.const).toBe(3);
    expect(schema.properties.entity).toBeDefined();
  });
});
