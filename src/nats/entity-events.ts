/**
 * entity-events — the JetStream transport for the dal-pg domain-event
 * contract (`EntityEvent`/`EntityEventPort` from `@primebrick/dal-pg`).
 *
 * Wire shape: `events.<service_code>.<entity>.<uuid>` — the action lives
 * in the payload, never the subject (trigger filters discriminate via
 * `job_trigger.filter` dot-paths). All events land on the durable
 * `ENTITY_EVENTS` stream; Job Handler is the ONLY sanctioned consumer —
 * cross-service reactions are declared as `job_triggers` rows, never as
 * direct subscriptions in consumer code.
 *
 * Retention: `max_age` bounds staleness globally; `max_msgs_per_subject`
 * bounds per-instance history (per-uuid subject → a hot row cannot evict
 * another row's events). `discard:"old"` = FIFO eviction — the publisher
 * NEVER blocks or throws on a full subject (verified empirically on
 * NATS 2.14.3: PubAck always succeeds, oldest evicted silently — and
 * `discard:"new"` per-subject is not honored on this version, newest
 * wins either way). A lane with no consumer can therefore never create
 * back-pressure on writers; the risk is silent loss for absent/slow
 * consumers, which the JH durable binding is what makes survivable.
 */

import { HONEST_FORMAT_HINTS, type EntityMeta, type MetaColumn, type ModuleEventsDecl } from "@primebrick/core";
import { NatsClient } from "./nats-client.js";

// The event contract is OWNED by dal-pg (`src/entity/events.ts` — the
// repo write path emits it). It is mirrored here STRUCTURALLY because
// the SDK must not gain a dal-pg dependency: `EntityEventPort` is an
// interface, so this port typechecks at the consumer's
// `dal.eventPort = makeNatsEntityEventPort(code)` assignment. Keep the
// shapes in sync — the wire is the real contract.
type EntityWriteAction =
  | "create" | "update" | "delete" | "restore" | "purge" | "duplicate"
  | "bulk_create" | "bulk_update" | "bulk_delete" | "bulk_restore" | "bulk_purge";
export interface EntityEventEnvelope {
  schema: 3;
  service: string;
  subject: string;
  emitted_at: string;
  emitted_by: string;
  action: EntityWriteAction;
  entity: string;
  uuid: string;
  version?: bigint;
}
export interface EntityEvent {
  event: EntityEventEnvelope;
  entity_diff: {
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    delta: Record<string, { old: unknown; new: unknown }> | null;
  };
  /** Grouped-operation section — present on bulk-op members and
   *  deferred-tx commit drains: `batch` correlates the sibling events,
   *  `uuids` is the operation's full row outcome (each member event is
   *  self-contained). Absent on plain single writes. */
  entities?: {
    batch: string;
    uuids: string[];
  };
}
export interface EntityEventDraft {
  event: Omit<EntityEventEnvelope, "service" | "subject">;
  entity_diff: EntityEvent["entity_diff"];
  entities?: EntityEvent["entities"];
}
export interface EntityEventPort {
  emit(event: EntityEventDraft): Promise<void>;
}

/** Structural parser boundary — consumers normally supply zod schemas, but
 *  the SDK never imports zod or inspects zod internals. */
export interface DomainEventParser<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | { success: false; error: unknown };
}

/** One authored semantic event entry. `payload_schema` is the consumer-side
 *  JSON-Schema derivation of the same parser and describes domain content only
 *  — never the platform-owned `event` envelope. */
export interface DomainEventSource<T = any> {
  schema: DomainEventParser<T>;
  payload_schema: Record<string, unknown>;
  label_key?: string;
  description_key?: string;
  entity: { entity: string; table?: string };
}

export type DomainEventSourceMap = Record<string, DomainEventSource<any>>;
type ParserOutput<P> = P extends DomainEventParser<infer T> ? T : never;
type PayloadFor<Events extends DomainEventSourceMap, Subject extends keyof Events> =
  Events[Subject] extends { schema: infer Parser } ? ParserOutput<Parser> : never;

export interface DomainEventEmitInput<Payload> {
  actor: string;
  entity: { uuid: string };
  headers?: Record<string, string>;
  payload: Payload;
}

export interface DomainEventEmitter<Events extends DomainEventSourceMap> {
  emit<Subject extends keyof Events & string>(
    subject: Subject,
    input: DomainEventEmitInput<PayloadFor<Events, Subject>>,
  ): Promise<void>;
}

const SEMANTIC_ENTITY_EVENT = /^events\.([a-z0-9_-]+)\.([a-z0-9_-]+)\.on\.([a-z0-9_-]+)$/;
const PLATFORM_RESERVED_KEYS = new Set(["event", "entity_diff", "entities"]);

function parseSemanticEntitySubject(subject: string): { service: string; entity: string; action: string } | null {
  const match = SEMANTIC_ENTITY_EVENT.exec(subject);
  if (!match) return null;
  return { service: match[1]!, entity: match[2]!, action: match[3]! };
}

function domainSchemaProperties(entry: DomainEventSource): Record<string, unknown> {
  const properties = entry.payload_schema["properties"];
  return typeof properties === "object" && properties !== null && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {};
}

function validateDomainEventSource(serviceCode: string, subject: string, entry: DomainEventSource): void {
  const parsed = parseSemanticEntitySubject(subject);
  if (!parsed) {
    throw new Error(`Domain event subject "${subject}" must use events.<service>.<entity>.on.<name> grammar`);
  }
  if (parsed.service !== serviceCode) {
    throw new Error(`Domain event subject "${subject}" service "${parsed.service}" does not match factory service "${serviceCode}"`);
  }
  if (parsed.entity !== entry.entity.entity) {
    throw new Error(`Domain event subject "${subject}" entity "${parsed.entity}" does not match declaration entity "${entry.entity.entity}"`);
  }
  for (const key of Object.keys(domainSchemaProperties(entry))) {
    if (PLATFORM_RESERVED_KEYS.has(key)) {
      throw new Error(`Domain event subject "${subject}" declares platform-owned top-level key "${key}"`);
    }
  }
}

function assertWirePayloadObject(subject: string, payload: unknown): asserts payload is Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error(`Domain event "${subject}" parser must produce a top-level object payload`);
  }
  for (const key of Object.keys(payload)) {
    if (PLATFORM_RESERVED_KEYS.has(key)) {
      throw new Error(`Domain event "${subject}" parser produced platform-owned top-level key "${key}"`);
    }
  }
}

/** Factory bound to the module's closed semantic-event vocabulary. Runtime
 *  validation is mandatory on every emission: malformed domain data never
 *  reaches the durable ENTITY_EVENTS stream. */
export function makeDomainEventEmitter<Events extends DomainEventSourceMap>(options: {
  serviceCode: string;
  events: Events;
}): DomainEventEmitter<Events> {
  for (const [subject, entry] of Object.entries(options.events)) {
    validateDomainEventSource(options.serviceCode, subject, entry);
  }
  return {
    async emit(subject, input) {
      const entry = (options.events as DomainEventSourceMap)[subject];
      if (!entry) {
        throw new Error(`Unknown domain event subject "${String(subject)}" for service "${options.serviceCode}"`);
      }
      const parsedSubject = parseSemanticEntitySubject(String(subject));
      if (!parsedSubject) {
        throw new Error(`Domain event subject "${String(subject)}" must use events.<service>.<entity>.on.<name> grammar`);
      }
      if (!input?.actor) {
        throw new Error(`Domain event "${String(subject)}" requires an explicit actor`);
      }
      if (!input?.entity?.uuid) {
        throw new Error(`Domain event "${String(subject)}" requires explicit entity uuid`);
      }
      const parsed = entry.schema.safeParse(input.payload);
      if (!parsed.success) {
        const detail = parsed.error instanceof Error ? parsed.error.message : String(parsed.error);
        throw new Error(`Domain event "${String(subject)}" payload validation failed: ${detail}`);
      }
      assertWirePayloadObject(String(subject), parsed.data);
      const wire = {
        event: {
          schema: 3 as const,
          service: options.serviceCode,
          subject: String(subject),
          emitted_at: new Date().toISOString(),
          emitted_by: input.actor,
          action: parsedSubject.action,
          entity: parsedSubject.entity,
          uuid: input.entity.uuid,
        },
        ...parsed.data,
      };
      await NatsClient.publish(String(subject), wire, input.headers);
    },
  };
}

function semanticEnvelopeJsonSchema(): Record<string, unknown> {
  const base = structuredClone(ENTITY_EVENT_PAYLOAD_SCHEMA) as Record<string, any>;
  const event = base.properties.event;
  event.properties.action = { type: "string", x_label_key: "app.entity_events.event.action" };
  delete event.properties.version;
  return event;
}

/** Derive the census/registry declaration from the same subject-keyed authoring
 *  source used by the emitter. The platform envelope schema is composed
 *  mechanically around each event's domain-content schema; zod never enters
 *  the registry or the SDK dependency graph. */
export function deriveModuleEventsDecl(events: DomainEventSourceMap): ModuleEventsDecl {
  return {
    emits: Object.entries(events).map(([subject, entry]) => {
      const domain = entry.payload_schema;
      const { type: _type, properties: _properties, required: domainRequiredValue, ...domainRest } = domain;
      const domainRequired = Array.isArray(domainRequiredValue)
        ? domainRequiredValue.filter((key): key is string => typeof key === "string")
        : [];
      return {
        subject,
        ...(entry.label_key ? { label_key: entry.label_key } : {}),
        ...(entry.description_key ? { description_key: entry.description_key } : {}),
        payload_schema: {
          ...domainRest,
          type: "object",
          required: ["event", ...domainRequired],
          properties: {
            event: semanticEnvelopeJsonSchema(),
            ...domainSchemaProperties(entry),
          },
        },
        entity: {
          entity: entry.entity.entity,
          ...(entry.entity.table ? { table: entry.entity.table } : {}),
        },
      };
    }),
  };
}

/** Stream all entity-domain events land on. */
export const ENTITY_EVENTS_STREAM = "ENTITY_EVENTS";
/** Subject prefix all entity-domain events publish under. */
export const ENTITY_EVENTS_FILTER = "events.>";
/** Retention: global staleness bound — events older than this purge. */
export const ENTITY_EVENTS_MAX_AGE_SECS = 72 * 3600; // 72h
/** Retention: per-instance (`...<uuid>` subject) history bound. */
export const ENTITY_EVENTS_MAX_MSGS_PER_SUBJECT = 100;

/**
 * Canonical subject for an entity event — per entity instance:
 * `events.<service_code>.<entity>.<uuid>`. Consumers bind
 * `events.<svc>.<entity>.>` for all actions/instances of an entity, or
 * the exact subject for a single row.
 */
export function entityEventSubject(serviceCode: string, entity: string, uuid: string): string {
  return `events.${serviceCode}.${entity}.${uuid}`;
}

/**
 * The `EntityEventPort` the Dal emits through — stamps `service` onto
 * the draft, publishes JetStream-durable to the per-uuid subject.
 * Assigned once at boot: `dal.eventPort = makeNatsEntityEventPort(code)`.
 */
export function makeNatsEntityEventPort(serviceCode: string): EntityEventPort {
  return {
    async emit(draft: EntityEventDraft): Promise<void> {
      const subject = entityEventSubject(serviceCode, draft.event.entity, draft.event.uuid);
      const event: EntityEvent = {
        ...draft,
        event: { ...draft.event, service: serviceCode, subject },
      };
      await NatsClient.publish(subject, event);
    },
  };
}

/** JSON Schema declared on auto-census emits — mirror of dal-pg
 *  `ENTITY_EVENT_SCHEMA` (the wire is the real contract). */
export const ENTITY_EVENT_PAYLOAD_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["event"],
  properties: {
    event: {
      type: "object",
      x_label_key: "app.entity_events.event",
      required: ["schema", "service", "subject", "emitted_at", "emitted_by", "action", "entity", "uuid"],
      properties: {
        schema: { const: 3 },
        service: { type: "string", x_label_key: "app.entity_events.event.service" },
        subject: { type: "string", x_label_key: "app.entity_events.event.subject" },
        emitted_at: { type: "string", format: "date-time", x_label_key: "app.entity_events.event.emitted_at" },
        emitted_by: { type: "string", format: "actor_token", x_label_key: "app.entity_events.event.emitted_by" },
        action: {
          enum: [
            "create", "update", "delete", "restore", "purge", "duplicate",
            "bulk_create", "bulk_update", "bulk_delete", "bulk_restore", "bulk_purge",
          ],
          x_label_key: "app.entity_events.event.action",
        },
        entity: { type: "string", x_label_key: "app.entity_events.event.entity" },
        uuid: { type: "string", format: "uuid", x_label_key: "app.entity_events.event.uuid" },
        version: { type: "integer", x_label_key: "app.entity_events.event.version" },
      },
    },
    entity_diff: {
      type: "object",
      x_label_key: "app.entity_events.entity_diff",
      required: ["before", "after", "delta"],
      properties: {
        before: { type: ["object", "null"], x_label_key: "app.entity_events.entity_diff.before" },
        after: { type: ["object", "null"], x_label_key: "app.entity_events.entity_diff.after" },
        delta: { type: ["object", "null"], x_label_key: "app.entity_events.entity_diff.delta" },
      },
    },
    entities: {
      type: "object",
      x_label_key: "app.entity_events.entities",
      required: ["batch", "uuids"],
      properties: {
        batch: { type: "string", format: "uuid", x_label_key: "app.entity_events.entities.batch" },
        uuids: {
          type: "array",
          items: { type: "string", format: "uuid" },
          x_label_key: "app.entity_events.entities.uuids",
        },
      },
    },
  },
};

/**
 * Column → JSON-schema leaf for the typed event snapshot. `pg_type`
 * (physical truth) wins; the UI `type` is the fallback. `badge.values`
 * keys become an `enum` so pickers can offer the closed vocabulary.
 */
function columnEventJsonSchema(col: MetaColumn): Record<string, unknown> {
  const enumVals = col.badge?.values ? Object.keys(col.badge.values) : null;
  const base: Record<string, unknown> = {};
  switch (col.pg_type) {
    case "boolean": case "bool":
      base.type = "boolean"; break;
    case "smallint": case "integer": case "bigint": case "serial": case "bigserial":
      base.type = "integer"; break;
    case "numeric": case "decimal": case "real": case "double precision": case "money":
      base.type = "number"; break;
    case "json": case "jsonb":
      break; // any shape — no type constraint
    default:
      switch (col.type) {
        case "boolean": base.type = "boolean"; break;
        case "number": case "ref_count": base.type = "number"; break;
        default: base.type = "string"; break;
      }
  }
  if (enumVals?.length) base.enum = enumVals;
  const fmt = honestColumnFormat(col, base["type"]);
  if (fmt) base.format = fmt;
  // Presentation hints for schema-driven pickers (filter composer,
  // payload-map navigator): the column's label key + per-enum-value
  // labels ride the schema so consumers translate, never guess.
  if (col.label_key) base.x_label_key = col.label_key;
  if (col.badge?.values) {
    const labels = Object.fromEntries(
      Object.entries(col.badge.values)
        .filter(([, v]) => typeof v.label_key === "string" && v.label_key)
        .map(([k, v]) => [k, v.label_key]),
    );
    if (Object.keys(labels).length > 0) base.x_enum_labels = labels;
  }
  return base;
}

/** Repository-managed audit stamps — identical semantics on every auditable
 *  entity and already carried by the event envelope (`actor`, `changed_at`,
 *  `action`, `version`). Kept OUT of the typed snapshot so the filter
 *  composer offers domain vocabulary only — and a `text` actor column never
 *  claims `uuid` format it cannot keep (`system:<code>` tokens are legal
 *  actors, so the census name-vs-format gate would be lied to). */
const DAL_AUDIT_STAMPS = new Set([
  "created_at", "created_by", "updated_at", "updated_by",
  "deleted_at", "deleted_by", "cloned_at", "cloned_by",
]);

/** Honest `format` for the census enrollment gate (name-vs-format honesty):
 *  only formats the physical type can keep. `ref` columns store the
 *  referenced row uuid. Name-declared hints apply to text leaves EXCEPT
 *  the uuid-promising ones (`*_by`, `*uuid*`): a text column named that way
 *  either stores real uuids (pg_type already says so) or the lie is the
 *  model's — the gate exists to surface it, not to be bypassed. */
function honestColumnFormat(col: MetaColumn, leafType: unknown): string | undefined {
  switch (col.pg_type) {
    case "uuid": return "uuid";
    case "timestamptz": case "timestamp with time zone":
    case "timestamp": case "timestamp without time zone": return "date-time";
    case "date": return "date";
  }
  if (col.type === "ref") return "uuid";
  if (leafType !== "string") return undefined;
  const hint = HONEST_FORMAT_HINTS.find((h) => h.re.test(col.key));
  if (!hint) return undefined;
  // `*_by` on a text column — `actor_token` is the honest claim
  // (`system:<code>` and uuids are both legal actors); never `uuid`,
  // which a varchar cannot keep.
  if (hint.formats.includes("actor_token")) return "actor_token";
  if (!hint.formats.includes("uuid")) return hint.formats[0];
  return undefined;
}

/**
 * Per-entity payload schema — clones the generic contract and types the
 * `before`/`after` snapshots + `delta` map from the entity's meta columns.
 * Drives the trigger filter composer (real `$.after.<column>` paths and
 * closed enum vocabularies) instead of untyped free JSONPath.
 */
export function entityEventPayloadSchema(meta?: EntityMeta): Record<string, unknown> {
  if (!meta?.columns?.length) return ENTITY_EVENT_PAYLOAD_SCHEMA;
  const snapshot: Record<string, unknown> = {};
  const deltaProps: Record<string, unknown> = {};
  for (const col of meta.columns) {
    if (!col.key || DAL_AUDIT_STAMPS.has(col.key)) continue;
    // `kind:"virtual"` columns are post-query enrichments (counter
    // projections, NATS lookups) attached by the service AFTER the fetch —
    // the write-path snapshots (`before`/`after`/`delta`) carry physical
    // rows only, so a virtual key in the schema would advertise a field
    // the events never contain (and its name-vs-format hints can never be
    // honored by a machine-state string).
    if (col.kind === "virtual") continue;
    const leaf = columnEventJsonSchema(col);
    snapshot[col.key] = leaf;
    // `delta.<col>.{old,new}` typed by the same leaf — `$.delta.status.new`
    // resolves the column's format/enum like `$.after.status` does, but the
    // LABEL is positional (old/new are different roles), never the column's.
    deltaProps[col.key] = {
      type: "object",
      properties: {
        old: { ...leaf, x_label_key: "app.entity_events.entity_diff.delta.old" },
        new: { ...leaf, x_label_key: "app.entity_events.entity_diff.delta.new" },
      },
      ...(leaf.x_label_key ? { x_label_key: leaf.x_label_key } : {}),
    };
  }
  const baseEntityDiff = (ENTITY_EVENT_PAYLOAD_SCHEMA.properties as Record<string, any>).entity_diff;
  return {
    ...ENTITY_EVENT_PAYLOAD_SCHEMA,
    properties: {
      ...(ENTITY_EVENT_PAYLOAD_SCHEMA.properties as Record<string, unknown>),
      entity_diff: {
        ...baseEntityDiff,
        properties: {
          before: { type: ["object", "null"], properties: snapshot, x_label_key: "app.entity_events.entity_diff.before" },
          after: { type: ["object", "null"], properties: snapshot, x_label_key: "app.entity_events.entity_diff.after" },
          delta: { type: ["object", "null"], properties: deltaProps, x_label_key: "app.entity_events.entity_diff.delta" },
        },
      },
    },
  };
}

/**
 * Ensure the `ENTITY_EVENTS` stream exists with the retention limits —
 * idempotent, call at service boot (createMicroservice does this).
 */
export async function ensureEntityEventsStream(): Promise<void> {
  await NatsClient.ensureStream(ENTITY_EVENTS_STREAM, [ENTITY_EVENTS_FILTER], {
    maxAgeSecs: ENTITY_EVENTS_MAX_AGE_SECS,
    maxMsgsPerSubject: ENTITY_EVENTS_MAX_MSGS_PER_SUBJECT,
    discard: "old",
  });
}

/**
 * Composition-root wiring for the dal-pg entity-event emission —
 * call ONCE per service boot, after `initDal()`:
 *
 *   await wireEntityEventEmission(dalInfra(), SERVICE_CODE);
 *
 * Ensures the ENTITY_EVENTS stream (idempotent) then binds
 * `dal.eventPort` — from that point every governed `svc` write emits by
 * construction (entity `@Entity(..., {events})` flags still gate). The
 * `dal` parameter is STRUCTURAL (SDK never imports dal-pg): anything
 * with a settable `eventPort`.
 */
export async function wireEntityEventEmission(
  dal: {
    eventPort?: EntityEventPort;
    /** Structural port optionally exposed by dal-pg's `Dal` — the RAM query
     *  index coherence handler (piece 6.9). The dependency direction is
     *  dal → sdk: this contract is structural, never an import. */
    ramIndexEventHandler?: (event: {
      entity: string;
      uuid: string;
      action: string;
      version?: bigint;
    }) => Promise<void>;
  },
  serviceCode: string,
): Promise<void> {
  // The port assignment is the entire initDal-time contract — pure, I/O-free.
  // Every NATS effect is deferred to the configured connect: wiring runs
  // inside initDal (createMicroservice step 2), LONG before the config-table
  // connect (step 6). Opening a connection here resolves the loopback
  // default — dead `nats_url` row on host by coincidence, fatal inside a
  // dev container where loopback is the container itself.
  dal.eventPort = makeNatsEntityEventPort(serviceCode);
  NatsClient.onConnect(async () => {
    await ensureEntityEventsStream();

    // RAM query index cross-instance coherence (piece 6.9 ratified): every
    // replica aligns its volatile index from the entity events of its OWN
    // service. Broadcast WITHOUT queue group — every instance must receive
    // each event (the NatsClient doc sanctions exactly this class: lifecycle
    // events, cache invalidation). Ciphertext-clean events carry no plaintext
    // (piece 4.8): the handler refetches + re-opens inside its own trust
    // domain, version-stamped so out-of-order replays discard themselves.
    // Local writes never wait on this — the write-through updates the local
    // index synchronously in the same operation.
    if (typeof dal.ramIndexEventHandler === "function") {
      const handler = dal.ramIndexEventHandler;
      await NatsClient.subscribe<EntityEvent>(`events.${serviceCode}.>`, async (event) => {
        try {
          const envelope = event?.event;
          if (!envelope?.entity || !envelope.uuid || !envelope.action) return;
          await handler({
            entity: envelope.entity,
            uuid: envelope.uuid,
            action: envelope.action,
            version: envelope.version,
          });
        } catch {
          // coherence is best-effort across instances — a failed alignment
          // never breaks the consumer loop; the next event re-aligns, and
          // cold indexes self-heal at warm by construction
        }
      });
    }
  });
}
