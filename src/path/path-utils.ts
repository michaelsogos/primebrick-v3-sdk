/**
 * path-utils — pure string path manipulation (the node:path purge,
 * arch-dynamic-port-fabric R.26, user-ratified option A: bun-native).
 *
 * Forward-slash canonical: every runtime file API (Bun.file/Bun.write/Bun.Glob)
 * accepts forward slashes on every platform including Windows, so join/resolve/
 * dirname here NEVER emit backslashes. Absolute detection covers POSIX roots,
 * Windows drive letters and UNC shares. Parity with node:path for the shapes
 * in use is encoded in the permanent test (probed expectations, not assumptions).
 */

export function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** Normalize slashes + collapse "." / ".." segments. Never emits trailing slash (except root). */
export function normalizePath(p: string): string {
  const s = p.replace(/\\/g, "/");
  const abs = isAbsolutePath(s);
  // prefix first — the drive/root piece is structural, not a segment
  let prefix = "";
  let rest = s;
  const drive = s.match(/^([a-zA-Z]:)\//);
  if (drive) {
    prefix = `${drive[1]}/`;
    rest = s.slice(3);
  } else if (s.startsWith("//")) {
    prefix = "//";
    rest = s.slice(2);
  } else if (s.startsWith("/")) {
    prefix = "/";
    rest = s.slice(1);
  }
  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!abs) out.push("..");
      continue;
    }
    out.push(part);
  }
  const joined = out.join("/");
  const result = prefix + joined;
  if (result === "" && abs) return prefix === "" ? "/" : prefix.replace(/\/+$/, "") || "/";
  return result === "" ? "." : result.replace(/\/+$/, "") || "/";
}

export function joinPath(...parts: string[]): string {
  const nonempty = parts.filter((x) => x !== "");
  if (nonempty.length === 0) return ".";
  return normalizePath(nonempty.join("/"));
}

export function resolvePath(...parts: string[]): string {
  // right-to-left: the first absolute segment wins; prepend cwd if none.
  let acc = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    acc = acc === "" ? parts[i] : `${parts[i]}/${acc}`;
    if (isAbsolutePath(parts[i])) return normalizePath(acc);
  }
  const cwd = (typeof process !== "undefined" ? process.cwd() : "/").replace(/\\/g, "/");
  return normalizePath(`${cwd}/${acc}`);
}

export function dirnamePath(p: string): string {
  const n = normalizePath(p);
  const idx = n.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return n.slice(0, idx);
}

export function basenamePath(p: string, ext?: string): string {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = n.slice(n.lastIndexOf("/") + 1);
  if (ext && base.endsWith(ext)) return base.slice(0, base.length - ext.length);
  return base;
}

export function extnamePath(p: string): string {
  const base = basenamePath(p);
  const idx = base.lastIndexOf(".");
  if (idx <= 0) return "";
  return base.slice(idx);
}

export function relativePath(from: string, to: string): string {
  const f = normalizePath(from).split("/").filter(Boolean);
  const t = normalizePath(to).split("/").filter(Boolean);
  let common = 0;
  while (common < f.length && common < t.length && f[common] === t[common]) common++;
  const ups = Array.from({ length: f.length - common }, () => "..");
  return [...ups, ...t.slice(common)].join("/") || ".";
}
