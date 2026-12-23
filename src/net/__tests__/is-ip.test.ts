/**
 * isIP parity proofs — expectations probed empirically from node:net.isIP
 * (R.26 doctrine: byte/behavior parity is the contract, encoded forever).
 */
import { describe, expect, it } from "vitest";
import { isIP } from "../is-ip.js";
import { extJsonStringify } from "../../json/ext-json.js";

// probed on node v22 — the exact reference outputs
const CASES: [string, 0 | 4 | 6][] = [
  ["1.2.3.4", 4],
  ["0.0.0.0", 4],
  ["255.255.255.255", 4],
  ["256.1.1.1", 0],
  ["01.2.3.4", 0],
  ["1.2.3", 0],
  ["1.2.3.4.5", 0],
  ["1.2.3.-4", 0],
  ["127.1", 0],
  ["1.2.3.04", 0],
  ["::1", 6],
  ["::", 6],
  ["fe80::1", 6],
  ["2001:db8::ff00:42:8329", 6],
  ["::ffff:1.2.3.4", 6],
  ["1::2::3", 0],
  ["fe80::1%eth0", 6],
  ["12345::", 0],
  ["::g", 0],
  ["1:2:3:4:5:6:7:8", 6],
  ["1:2:3:4:5:6:7:8:9", 0],
  ["", 0],
];

describe("isIP — node:net parity", () => {
  for (const [input, expected] of CASES) {
    it(`isIP(${extJsonStringify(input)}) === ${expected}`, () => {
      expect(isIP(input)).toBe(expected);
    });
  }
});
