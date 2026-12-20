/**
 * Field crypto service — the composed ARCH crypto core (FLE, M1).
 *
 * Envelope encryption: DEK per data subject (AES-256-GCM) encrypts the
 * fields; the KEK lives in the KMS and never enters the application —
 * DEKs are stored wrapped in `<schema>.crypto_keys` and unwrapped through
 * the KMS on demand.
 *
 * Cache doctrine (ratified): operation-scoped, never TTL. The steady-state
 * read path of hot-tier fields never decrypts at all (it serves the RAM
 * mirror), so unwrap happens only on writes, boot rebuilds and encrypted-
 * only reads — and there the natural reuse unit IS the operation. A TTL
 * cache would buy performance on a path that does not use it while delaying
 * revocation for nothing: `service.session()` per operation is the whole
 * design — maximal revocability at zero cost.
 *
 * Concurrency: two operations creating the same subject's key race exactly
 * once — the store's ON CONFLICT insert elects one winner; losers discard
 * their material (zeroized best-effort) and unwrap the winner's row. The
 * subject ends up with exactly one DEK, always.
 */
import { randomBytesWeb } from "./random-web.js";
import type { KmsProvider } from "./kms-provider.js";
import type { PgCryptoKeyStore } from "./crypto-keys.js";
import {
  ERASED_SENTINEL,
  isFieldCiphertext,
  openFieldValue,
  parseFieldCiphertext,
  sealFieldValue,
} from "./field-crypto.js";

/** The subject's DEK was destroyed (crypto-shredding) — every ciphertext of
 *  the subject is permanently unreadable. Read paths translate this into
 *  the `[[erased]]` sentinel; it is a terminal state, never an error. */
export class FieldKeyDestroyedError extends Error {
  constructor(subject: string) {
    super(`DEK for subject ${subject} was destroyed`);
    this.name = "FieldKeyDestroyedError";
  }
}

export interface FieldCryptoServiceDeps {
  kms: KmsProvider;
  keys: PgCryptoKeyStore;
}

export class FieldCryptoService {
  private readonly kms: KmsProvider;
  private readonly keys: PgCryptoKeyStore;

  constructor(deps: FieldCryptoServiceDeps) {
    this.kms = deps.kms;
    this.keys = deps.keys;
  }

  /** Open an operation-scoped crypto session. One session = one operation
   *  (request, transaction, batch step): the DEK cache lives and dies with
   *  it. Call `dispose()` when the operation ends to zeroize key material. */
  session(): FieldCryptoSession {
    return new FieldCryptoSession(this.kms, this.keys);
  }

  /**
   * Crypto-shredding — destroy the subject's DEK. The wrapped key material
   * is physically erased from the store; every ciphertext of the subject —
   * live rows, backups, replicas, logs — becomes permanently unreadable and
   * renders `[[erased]]` with no update anywhere. NIST SP 800-57
   * cryptographic sanitization. Idempotent.
   */
  async destroySubjectKey(subject: string): Promise<void> {
    await this.keys.markDestroyed(subject);
  }
}

export class FieldCryptoSession {
  private readonly kms: KmsProvider;
  private readonly keys: PgCryptoKeyStore;
  private readonly cache = new Map<string, Uint8Array>();
  private readonly pending = new Map<string, Promise<Uint8Array>>();

  constructor(kms: KmsProvider, keys: PgCryptoKeyStore) {
    this.kms = kms;
    this.keys = keys;
  }

  /** Resolve the subject's DEK — from the operation cache, or unwrapped
   *  through the KMS, or created fresh on first use. Concurrent resolution
   *  of the same subject inside one session dedupes to a single flight. */
  private resolveDek(subject: string): Promise<Uint8Array> {
    const cached = this.cache.get(subject);
    if (cached) return Promise.resolve(cached);
    const inFlight = this.pending.get(subject);
    if (inFlight) return inFlight;
    const flight = this.loadOrCreateDek(subject)
      .then((dek) => {
        this.cache.set(subject, dek);
        return dek;
      })
      .finally(() => this.pending.delete(subject));
    this.pending.set(subject, flight);
    return flight;
  }

  private async loadOrCreateDek(subject: string): Promise<Uint8Array> {
    const row = await this.keys.findBySubject(subject);
    if (row) {
      if (row.wrapped_dek === null) throw new FieldKeyDestroyedError(subject);
      return this.kms.unwrap(row.wrapped_dek);
    }
    // First use: generate the DEK locally, wrap it through the KMS, persist
    // the wrapped blob. The plaintext DEK never touches the database.
    const dek = randomBytesWeb(32);
    const wrapped = await this.kms.wrap(dek);
    const inserted = await this.keys.insertWrapped(subject, wrapped);
    if (inserted) return dek;
    // Lost the creation race — discard our material and unwrap the winner's.
    dek.fill(0);
    const winner = await this.keys.findBySubject(subject);
    if (!winner) throw new Error(`crypto_keys race resolution failed for subject ${subject}`);
    if (winner.wrapped_dek === null) throw new FieldKeyDestroyedError(subject);
    return this.kms.unwrap(winner.wrapped_dek);
  }

  /** Seal a plaintext field value for the subject. */
  async seal(subject: string, plaintext: string): Promise<string> {
    const dek = await this.resolveDek(subject);
    return sealFieldValue(dek, subject, plaintext);
  }

  /**
   * Open a field ciphertext — strict: the input MUST be a well-formed
   * ciphertext. Throws FieldKeyDestroyedError when the subject was erased,
   * FieldIntegrityViolationError on tampering, FieldCiphertextFormatError
   * on non-ciphertext input.
   */
  async open(value: string): Promise<string> {
    const parsed = parseFieldCiphertext(value);
    const dek = await this.resolveDek(parsed.subject);
    return openFieldValue(dek, value);
  }

  /**
   * Read-path rendering helper: non-ciphertext values pass through unchanged
   * (mixed migration states stay readable); ciphertext of a destroyed
   * subject renders `[[erased]]`; integrity violations still throw — a
   * tampered ciphertext is an anomaly, never an erasure.
   */
  async openOrErased(value: string): Promise<string> {
    if (!isFieldCiphertext(value)) return value;
    try {
      return await this.open(value);
    } catch (err) {
      if (err instanceof FieldKeyDestroyedError) return ERASED_SENTINEL;
      throw err;
    }
  }

  /** Best-effort zeroization of every cached DEK. Call at operation end. */
  dispose(): void {
    for (const dek of this.cache.values()) dek.fill(0);
    this.cache.clear();
  }
}
