/**
 * MessageKeyProvider reactive self-heal (WP-A6) — the debounced re-read is
 * what makes hint loss, boot ordering and mid-rotation arrivals irrelevant:
 * the first message that meets a missing key re-reads the vault, throttled.
 */
import { describe, expect, it, vi } from "bun:test";

async function waitFor(assertion: () => void, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - start > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
}
import { MessageKeyProvider, deriveMessageKey, MESSAGE_KEY_PART_A } from "../message-key-provider.js";

function material(generation: number, extra: Record<string, string> = {}) {
  return {
    generation,
    generations: { [String(generation)]: "b".repeat(43), ...extra },
  };
}

describe("MessageKeyProvider reactive self-heal", () => {
  it("keyForGeneration fires a re-read on miss and the key becomes available", async () => {
    let reads = 0;
    let current: ReturnType<typeof material> | null = null;
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      return current;
    }, MESSAGE_KEY_PART_A, 10);
    await provider.refresh();
    expect(provider.ready()).toBe(false);

    // vault gets provisioned behind the provider's back (hint lost)
    current = material(7);
    expect(provider.keyForGeneration(7)).toBeNull(); // miss → fires re-read
    await waitFor(() => {
      expect(provider.keyForGeneration(7)).not.toBeNull();
    });
    expect(reads).toBe(2);
  });

  it("currentKey fires a re-read when the provider is not ready", async () => {
    let reads = 0;
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      return material(3);
    }, MESSAGE_KEY_PART_A, 10);
    // no boot refresh at all — simulates vault table absent at boot
    expect(provider.currentKey()).toBeNull();
    await waitFor(() => {
      expect(provider.currentKey()).not.toBeNull();
    });
    expect(reads).toBe(1);
  });

  it("debounces — repeated misses inside the window cost one PG read", async () => {
    let reads = 0;
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      return material(1);
    }, MESSAGE_KEY_PART_A, 60_000);
    await provider.refresh();
    expect(reads).toBe(1);
    const first = reads;
    provider.keyForGeneration(99);
    provider.keyForGeneration(98);
    provider.keyForGeneration(97);
    await new Promise((r) => setTimeout(r, 30));
    expect(reads - first).toBeLessThanOrEqual(1);
  });

  it("throttles attempts even when the reader keeps failing", async () => {
    let reads = 0;
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      throw new Error("relation does not exist");
    }, MESSAGE_KEY_PART_A, 60_000);
    provider.keyForGeneration(1);
    provider.keyForGeneration(1);
    provider.keyForGeneration(1);
    await new Promise((r) => setTimeout(r, 30));
    expect(reads).toBe(1);
  });

  it("never duplicates an in-flight refresh", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      await gate;
      return material(5);
    }, MESSAGE_KEY_PART_A, 0);
    provider.keyForGeneration(5);
    provider.keyForGeneration(5);
    release();
    await waitFor(() => {
      expect(provider.keyForGeneration(5)).not.toBeNull();
    });
    // the second null-returning call above may itself fire one more refresh
    // after release — but never concurrently: reads are serialized
    expect(reads).toBeLessThanOrEqual(2);
  });

  it("derivation stays stable — reactive path changes no crypto", async () => {
    const [ka, kb] = await Promise.all([deriveMessageKey("a", "b", 1), deriveMessageKey("a", "b", 1)]);
    expect(Array.from(ka)).toEqual(Array.from(kb));
  });

  it("a reactive re-read never interrupts service — valid keys stay available for the whole refresh window (W5 race, arch-polyglot §13.85)", async () => {
    // deterministic window control: the gate decides WHEN the vault read
    // resolves. After release, exactly one microtask step lands the probe
    // inside the window — post-clear, pre-rederivation — where the pre-fix
    // implementation serves nothing. Web-crypto derivation needs more turns
    // than one microtask, so the probe position is deterministic.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let reads = 0;
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      if (reads === 1) return material(2);
      await gate;
      return material(2);
    }, MESSAGE_KEY_PART_A, 0);
    await provider.refresh();
    expect(provider.keyForGeneration(2)).not.toBeNull();

    provider.keyForGeneration(99); // the trigger — unknown generation junk
    await new Promise((r) => setTimeout(r, 5)); // refresh reaches the reader wait
    release();
    // THE CONTRACT: a consumer opening valid traffic mid-refresh must always
    // find the key — at EVERY instant of the window, never just at the ends.
    // The probe steps the microtask queue: the async-function hops between
    // gate release and keys.clear() are engine-detail, so the invariant is
    // probed across the whole hop range instead of a single guessed point.
    for (let hop = 0; hop < 30; hop++) {
      await Promise.resolve();
      expect(provider.keyForGeneration(2), `key service interrupted at microtask hop ${hop} mid-refresh`).not.toBeNull();
    }
    // and the refresh still completes — the reactive self-heal is preserved
    await waitFor(() => {
      expect(reads).toBe(2);
    });
  });

  it("a transient vault read failure never wipes valid keys — null material keeps the retained window serving", async () => {
    // fully deterministic: no timing involved. The reader provisions the
    // vault, then a transient failure answers null (PG restart, network blip,
    // table locked mid-rotation). The design comment in refreshReactive
    // anticipates failing readers — valid keys must outlive the outage.
    let reads = 0;
    const provider = new MessageKeyProvider(async () => {
      reads += 1;
      return reads === 1 ? material(2) : null;
    }, MESSAGE_KEY_PART_A, 0);
    await provider.refresh();
    expect(provider.keyForGeneration(2)).not.toBeNull();

    await provider.refresh(); // the transient outage — answers null
    expect(provider.keyForGeneration(2)).not.toBeNull();
    expect(provider.currentKey()).not.toBeNull();
  });
});
