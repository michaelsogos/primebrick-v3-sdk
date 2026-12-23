/**
 * Vault holder — the sdk-level singleton consumers reach through, the same
 * shape as the cache-port holder. The factory (`create-microservice` boot
 * slot 6d) constructs the service's VaultSecrets and sets it here; consumers
 * (auth-ports adapters, providers, bytepath machinery) pull values through
 * `getVaultSecrets()` — greppable call sites, visibility as enforcement.
 */

import type { VaultSecrets } from "./vault-secrets.js";

let instance: VaultSecrets | null = null;

export function setVaultSecrets(vault: VaultSecrets): void {
  instance = vault;
}

/** The boot-wired vault — throws when accessed before the factory slot ran.
 *  A consumer asking for secrets before the loader exists is a wiring bug
 *  and must be loud, never a silent null. */
export function getVaultSecrets(): VaultSecrets {
  if (instance === null) {
    throw new Error("VaultSecrets accessed before the boot loader wired it — the vault slot runs before service init");
  }
  return instance;
}

/** Presence probe for optional consumption paths (auth wiring resolves
 *  before the vault slot in early boot — lazy consumers re-read after
 *  `invalidateAuthConfig`). Never use this to skip required secrets. */
export function peekVaultSecrets(): VaultSecrets | null {
  return instance;
}
