/**
 * isIP — faithful port of node:net.isIP (the node:net purge, arch-dynamic-port-fabric
 * R.26). Pure string logic, zero runtime dependency: the parity contract is encoded
 * in the permanent test against node-probed edge cases (leading zeros rejected in
 * v4, zone ids accepted in v6, single compression only).
 *
 * Returns 4 for a valid IPv4 address, 6 for a valid IPv6 address, 0 otherwise.
 */

const IPV4_PART = /^(0|[1-9]\d{0,2})$/;

function isIPv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!IPV4_PART.test(part)) return false;
    // leading zeros are rejected by the pattern above (0|1-9…) except bare "0";
    // range check completes the octet validation.
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;

function isIPv6(ipInput: string): boolean {
  // zone id (%eth0) — accepted by node:net.isIP, stripped before group validation
  let ip = ipInput;
  const zone = ip.indexOf("%");
  if (zone >= 0) {
    if (zone === ip.length - 1) return false; // empty zone id
    ip = ip.slice(0, zone);
    if (ip.length === 0) return false;
  }

  const compressionCount = ip.split("::").length - 1;
  if (compressionCount > 1) return false;

  // embedded IPv4 is valid only as the LAST group
  const lastColon = ip.lastIndexOf(":");
  const lastGroup = lastColon >= 0 ? ip.slice(lastColon + 1) : ip;
  let v4Groups = 0;
  let scan = ip;
  if (lastGroup.includes(".")) {
    if (!isIPv4(lastGroup)) return false;
    v4Groups = 2; // an embedded v4 counts as two 16-bit groups
    scan = ip.slice(0, lastColon + 1) + "0:0"; // placeholder keeps group arithmetic simple — removed below
    // rebuild without the v4 tail for hex validation
    scan = ip.slice(0, lastColon);
    if (scan === "" ) {
      // ip was exactly the v4 (e.g. "::ffff:1.2.3.4" keeps "::ffff" — handled by scan logic below)
      scan = "";
    }
  }

  const hasCompression = compressionCount === 1;
  let head: string[];
  let tail: string[];
  if (v4Groups > 0) {
    // scan holds the hex portion without the v4 tail; re-split honoring compression
    const halves = scan.split("::");
    head = halves[0] === "" ? [] : halves[0].split(":").filter((s) => s !== "");
    tail = halves.length === 2 ? (halves[1] === "" ? [] : halves[1].split(":").filter((s) => s !== "")) : [];
  } else {
    const halves = ip.split("::");
    head = halves[0] === "" ? [] : halves[0].split(":").filter((s) => s !== "");
    tail = halves.length === 2 ? (halves[1] === "" ? [] : halves[1].split(":").filter((s) => s !== "")) : [];
  }

  // edge: leading/trailing single colon without compression is invalid
  if (!hasCompression && (ip.startsWith(":") || ip.endsWith(":"))) return false;

  const groups = [...head, ...tail];
  if (!groups.every((g) => HEX_GROUP.test(g))) return false;

  const total = head.length + tail.length + v4Groups;
  if (hasCompression) {
    return total < 8; // compression must elide at least one group
  }
  return total === 8;
}

/** Drop-in for node:net.isIP — 4 / 6 / 0. */
export function isIP(ip: string): 0 | 4 | 6 {
  if (isIPv4(ip)) return 4;
  if (isIPv6(ip)) return 6;
  return 0;
}
