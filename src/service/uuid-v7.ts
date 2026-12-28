/**
 * uuid v7 generator (RFC 9562 §5.7) — 48-bit ms timestamp + version +
 * 12-bit rand_a + variant + 62-bit rand_b.
 *
 * Justified duplication of dal-pg's newUuidV7: the dependency direction is
 * dal → sdk, never the reverse — entity-router (P8) needs caller-minted v7
 * identity because dal-pg entities validate uuid v7 at the write boundary.
 * Same layout PostgreSQL uuidv7() produces.
 */
export function newUuidV7(): string {
  const rand = crypto.getRandomValues(new Uint8Array(10));
  let randA = BigInt((rand[0]! << 8) | rand[1]!) & 0xfffn;
  let randB = 0n;
  for (let i = 2; i < 10; i++) randB = (randB << 8n) | BigInt(rand[i]!);
  randB &= (1n << 62n) - 1n;
  const ts = BigInt(Date.now());
  return (
    (ts >> 16n).toString(16).padStart(8, "0") + "-" +
    (ts & 0xffffn).toString(16).padStart(4, "0") + "-" +
    (0x7000n | randA).toString(16).padStart(4, "0") + "-" +
    (0x8000n | (randB >> 48n)).toString(16).padStart(4, "0") + "-" +
    (randB & 0xffffffffffffn).toString(16).padStart(12, "0")
  );
}
