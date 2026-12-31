/**
 * capture-slot — the leaf-level request-body capture slot, shared between
 * the body-reading funnels and the payload-capture machinery without an
 * import cycle (ext-json is a low-level leaf; payload-capture imports it).
 *
 * The contract lives in payload-capture.ts — this module carries only the
 * storage primitive so both sides of the cycle can depend on it leafward.
 */

const REQ_BODY_CAPTURE_SLOT = Symbol.for("primebrick.telemetry.req_body_capture");

interface CaptureCarrier {
  [REQ_BODY_CAPTURE_SLOT]?: string;
}

/** Raw stash — enablement is the caller's decision (payloadCaptureEnabled). */
export function stashCaptureSlot(req: unknown, text: string): void {
  if (req && typeof req === "object") {
    (req as CaptureCarrier)[REQ_BODY_CAPTURE_SLOT] = text;
  }
}

/** Raw read — undefined when no funnel ran. */
export function readCaptureSlot(req: unknown): string | undefined {
  if (req && typeof req === "object") {
    return (req as CaptureCarrier)[REQ_BODY_CAPTURE_SLOT];
  }
  return undefined;
}
