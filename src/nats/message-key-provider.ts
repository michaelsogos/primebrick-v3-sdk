/**
 * Message key provider — split-key derivation for fabric encryption (WP-A).
 *
 * Dual-control model: the encryption key requires TWO independent halves —
 *   parte_A = MESSAGE_KEY_PART_A, compile-time constant in this artifact (below)
 *   parte_B = rotating material in `system.config_entries` (PG), written by the
 *             BE RotatingSecretEngine and read by services ONLY via direct DAL —
 *             it NEVER transits on NATS (that circularity is what killed the
 *             original rotating-secret design).
 *
 *   enc_key(gen) = HMAC-SHA256(parte_A, parte_B_gen + ":" + gen) → 32 raw bytes
 *
 * A compromise of PG alone, the repo alone, or NATS storage alone yields
 * nothing — decryption requires all three domains.
 *
 * NOTE FOR POSTERITY — parte_A is TEMPORARILY hardcoded in this artifact.
 * Today any module can self-register into the platform, so the sdk artifact
 * itself is the only service-local trust boundary available. When module
 * certification lands (external authority — SPIFFE/cloud-attestation style),
 * each module will carry a SIGNED file attesting its identity; that file's
 * material is the ATTESTATION, and the fleet-wide bus key will be derived
 * post-attestation — not necessarily from this constant. Do not "clean up"
 * this constant without the certification mechanism in place: removing it
 * silently downgrades fabric encryption to single-control.
 */
import { hmacSha256Web } from "../crypto/hmac-web.js";

/**
 * parte_A — fleet-common derivation root. See the posterity note above.
 * Not a credential: useless alone without live access to parte_B in PG.
 */
export const MESSAGE_KEY_PART_A = "pb-mkroot-v1:8f3c2a91e47b4d06f1a593c7d28b4e05a6c1f902d7b3485e96a0c3d51f2e7b89";

/** shape of the `service_message_key_material` row value in system.config_entries */
export interface MessageKeyMaterial {
  generation: number;
  /** generation number → base64url parte_B for that generation (trimmed to the key window) */
  generations: Record<string, string>;
}

export async function deriveMessageKey(partA: string, partB: string, generation: number): Promise<Uint8Array> {
  // byte-identical digest by algorithm definition — HMAC-SHA256 has no
  // implementation degrees of freedom, so keys derived pre/post purge match.
  return hmacSha256Web(new TextEncoder().encode(partA), `${partB}:${generation}`);
}

/**
 * Reader port — implemented by createMicroservice wiring (A6) as a direct DAL
 * read on system.config_entries. Injectable for tests and for the boot order:
 * the provider never owns the connection, only the derivation and the cache.
 */
export type MessageKeyMaterialReader = () => Promise<MessageKeyMaterial | null>;

export class MessageKeyProvider {
  private keys = new Map<number, Uint8Array>();
  private currentGeneration: number | null = null;

  constructor(
    private readonly reader: MessageKeyMaterialReader,
    private readonly partA: string = MESSAGE_KEY_PART_A,
    /** reactive self-heal throttle — a miss never re-reads PG more than once per window */
    private readonly refreshDebounceMs: number = 30_000,
  ) {}

  private refreshInFlight: Promise<void> | null = null;
  private lastRefreshAt = 0;

  /**
   * Reactive self-heal — fired when traffic meets a missing key (either
   * direction). Debounced: unknown-generation junk can cost at most one
   * small PG read per window per instance, and a refresh already running
   * is never duplicated. This is what makes hint loss and boot ordering
   * irrelevant: the first message after material appears re-reads it.
   */
  private refreshReactive(): void {
    if (this.refreshInFlight) return;
    if (Date.now() - this.lastRefreshAt < this.refreshDebounceMs) return;
    // throttle on ATTEMPTS, not just successes — a failing reader (vault
    // table not provisioned yet) must not be hammered by every message.
    this.lastRefreshAt = Date.now();
    this.refreshInFlight = this.refresh()
      .catch(() => {})
      .finally(() => {
        this.refreshInFlight = null;
      });
  }

  /** Re-read the material row and re-derive the live generation window.
   *  The swap is atomic BY CONSTRUCTION: derivations are async (Web Crypto),
   *  so a clear-then-refill would open a window where every consumer lookup
   *  fails — one unknown-generation junk message would blank valid service
   *  (the W5 race, arch-polyglot §13.85). Keys are derived into a fresh map
   *  and swapped in one synchronous assignment at the end: the old window
   *  keeps serving for the whole refresh. A null/failed read changes nothing
   *  — transient vault outages never wipe keys whose retention window is
   *  days wide by design. */
  async refresh(): Promise<void> {
    const material = await this.reader();
    if (!material) return;
    const next = new Map<number, Uint8Array>();
    await Promise.all(
      Object.entries(material.generations ?? {}).map(async ([gen, partB]) => {
        const g = Number(gen);
        if (Number.isFinite(g) && partB) next.set(g, await deriveMessageKey(this.partA, partB, g));
      }),
    );
    this.keys = next;
    this.currentGeneration = next.has(material.generation) ? material.generation : null;
  }

  ready(): boolean {
    return this.currentGeneration !== null;
  }

  /** Publishers seal ONLY with the current generation. */
  currentKey(): { key: Uint8Array; generation: number } | null {
    if (this.currentGeneration === null) {
      this.refreshReactive();
      return null;
    }
    const key = this.keys.get(this.currentGeneration);
    return key ? { key, generation: this.currentGeneration } : null;
  }

  /** Consumers open with whatever generation the message was sealed with —
   *  any generation inside the retained window (7-day cap, autowired). */
  keyForGeneration(generation: number): Uint8Array | null {
    const key = this.keys.get(generation) ?? null;
    if (!key) this.refreshReactive();
    return key;
  }
}

let activeMessageKeyProvider: MessageKeyProvider | null = null;

export function setMessageKeyProvider(provider: MessageKeyProvider | null): void {
  activeMessageKeyProvider = provider;
}

export function getMessageKeyProvider(): MessageKeyProvider | null {
  return activeMessageKeyProvider;
}
