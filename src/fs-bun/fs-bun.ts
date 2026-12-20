/**
 * fs-bun — the platform filesystem primitives on bun-native APIs (the node:fs
 * purge, arch-dynamic-port-fabric R.26, user-ratified option A: bun-native,
 * no shims). Async by construction — Bun file APIs are async throughout.
 *
 * Idioms established here (measured empirically on Bun v1.4):
 *   - Bun.write creates parent directories automatically — no mkdir needed
 *     before writes, ever.
 *   - Bun.file(p).exists() is FILE-ONLY — it answers false for directories.
 *     Directory existence is probed by scanning inside a try (ENOENT = absent).
 *   - Bun.Glob.scan returns paths forward-slashed relative to the scan cwd.
 */

import { joinPath } from "../path/path-utils.js";

/** Read a text file utf-8. */
export async function readTextFile(path: string): Promise<string> {
  return Bun.file(path).text();
}

/** Write a text file, creating parent directories as needed. Returns bytes written. */
export async function writeTextFile(path: string, content: string): Promise<number> {
  return Bun.write(path, content);
}

/** File existence — regular files only (never true for directories). */
export async function fileExists(path: string): Promise<boolean> {
  return Bun.file(path).exists();
}

/**
 * Directory existence probe. Bun.file().exists() answers false for directories,
 * so the honest probe is a one-entry scan inside a try: ENOENT means absent.
 */
export async function dirExists(path: string): Promise<boolean> {
  try {
    const g = new Bun.Glob("*");
    for await (const _ of g.scan({ cwd: path, onlyFiles: false })) {
      return true; // at least one entry — the directory exists
    }
    return true; // empty but scan succeeded — the directory exists
  } catch {
    return false;
  }
}

export interface DirEntry {
  /** entry name only (never a path) */
  name: string;
  isDirectory: boolean;
}

/**
 * Read a directory's immediate entries with type discrimination — the
 * readdirSync({withFileTypes:true}) replacement. Missing directory answers
 * an empty list (same tolerance the boot probes relied on with existsSync guards).
 */
export async function readDir(path: string): Promise<DirEntry[]> {
  const out: DirEntry[] = [];
  let files: string[] = [];
  let dirs: string[] = [];
  try {
    const gf = new Bun.Glob("*");
    // glob output normalized to forward slashes — on Windows recursive scans
    // emit backslashes (measured empirically), and the platform doctrine is
    // forward-slash canonical everywhere.
    for await (const f of gf.scan({ cwd: path, onlyFiles: true })) files.push(f.replace(/\\/g, "/"));
    const gd = new Bun.Glob("*");
    for await (const d of gd.scan({ cwd: path, onlyFiles: false })) dirs.push(d.replace(/\\/g, "/"));
  } catch {
    return [];
  }
  const fileSet = new Set(files);
  for (const name of new Set([...files, ...dirs])) {
    out.push({ name, isDirectory: !fileSet.has(name) });
  }
  return out;
}

/** Recursive file listing under root — readdir-walk replacement. Paths forward-slashed relative to root. */
export async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const g = new Bun.Glob("**/*");
    for await (const f of g.scan({ cwd: root, onlyFiles: true })) out.push(f.replace(/\\/g, "/"));
  } catch {
    return [];
  }
  return out;
}

/** stat mtime in milliseconds — null when the path does not exist (the existsSync+statSync guard pair collapses). */
export async function mtimeMs(path: string): Promise<number | null> {
  try {
    return (await Bun.file(path).stat()).mtimeMs;
  } catch {
    return null;
  }
}

/** Remove a file or directory tree — rmSync({recursive}) replacement. No error when absent. */
/** Read a file as raw bytes — binary-safe (docs packs carry assets). */
export async function readFileBytes(path: string): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(path).arrayBuffer());
}

/** Copy a single file byte-exact, creating parent dirs. */
export async function copyFile(src: string, dest: string): Promise<void> {
  await Bun.write(dest, Bun.file(src));
}

/** Copy a directory tree byte-exact — absent source is a no-op. */
export async function copyTree(srcDir: string, destDir: string): Promise<void> {
  if (!(await dirExists(srcDir))) return;
  for (const rel of await listFilesRecursive(srcDir)) {
    await copyFile(joinPath(srcDir, rel), joinPath(destDir, rel));
  }
}

/** Delete a single file — absent is a no-op (ghost-cleanup semantics). */
export async function removeFile(path: string): Promise<void> {
  try {
    await Bun.file(path).delete();
  } catch {
    // absent — nothing to delete
  }
}

export async function removeTree(path: string): Promise<void> {
  const { $ } = await import("bun");
  await $`rm -rf ${path}`.quiet().nothrow();
}

/** Create a temp directory with the given prefix inside parent — mkdtempSync replacement. */
export async function makeTempDir(parent: string, prefix: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const dir = `${parent}/${prefix}${suffix}`;
  // Bun.write auto-creates parents — a keeper file materializes the directory itself.
  await Bun.write(`${dir}/.keep`, "");
  return dir;
}
