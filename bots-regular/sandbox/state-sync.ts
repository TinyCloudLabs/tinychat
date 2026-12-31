// Self-contained sovereign state hydrate/harvest helper executed inside a regular-bot sandbox via provider.exec().
// Imports only node:* built-ins so it runs inside the minimal sandbox container image with zero extra packages.
// Enforces O_NOFOLLOW, single-link regular files (nlink === 1), byte caps, and never harvests owner-only laws.md.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";

const HARVEST_PREFIX = "__TCAP_STATE_HARVEST__:";
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const READ_FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
const WRITE_NEW_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NOCTTY;
const SLASH = Buffer.from("/");
const UTF8 = new TextDecoder("utf-8", { fatal: true });

const LIMITS: Readonly<Record<string, number>> = {
  "memory.md": 64 * 1024,
  "laws.md": 16 * 1024,
  "wards.json": 64 * 1024,
  "checkpoint.json": 128 * 1024,
};
const ALL_FILES = ["memory.md", "laws.md", "wards.json", "checkpoint.json"] as const;
const WRITABLE_FILES = ["memory.md", "wards.json", "checkpoint.json"] as const;
const MAX_REMOVE_DEPTH = 64;

function at(fd: number, name?: Buffer): Buffer {
  const dir = Buffer.from(`/proc/self/fd/${fd}`);
  return name ? Buffer.concat([dir, SLASH, name]) : dir;
}

function openSubdirNoFollow(root: string, segments: readonly string[], create: boolean): { fd?: number; reason?: string } {
  if (create) {
    try { mkdirSync(root, { recursive: true, mode: 0o700 }); } catch { /* checked by open below */ }
  }
  let fd: number;
  try {
    fd = openSync(root, DIRECTORY_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    if (code === "ELOOP") return { reason: "symlink" };
    if (code === "ENOTDIR") {
      return { reason: lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() ? "symlink" : "special_file" };
    }
    return { reason: "io" };
  }
  for (const segment of segments) {
    const name = Buffer.from(segment);
    if (create) {
      try {
        mkdirSync(at(fd, name), 0o700);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          closeSync(fd);
          return { reason: code === "ELOOP" ? "symlink" : "io" };
        }
      }
    }
    let next: number;
    try {
      next = openSync(at(fd, name), DIRECTORY_FLAGS);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const isSymlink = code === "ENOTDIR" && lstatSync(at(fd, name), { throwIfNoEntry: false })?.isSymbolicLink() === true;
      closeSync(fd);
      if (code === "ENOENT") return {};
      return { reason: code === "ELOOP" || isSymlink ? "symlink" : code === "ENOTDIR" ? "special_file" : "io" };
    }
    closeSync(fd);
    fd = next;
  }
  return { fd };
}

function safeRead(dirFd: number, file: string, maxBytes: number): { status: "ok"; content: string } | { status: "missing" } | { status: "rejected"; reason: string } {
  let fd: number;
  try {
    fd = openSync(at(dirFd, Buffer.from(file)), READ_FILE_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") return { status: "rejected", reason: "symlink" };
    if (code === "EISDIR" || code === "ENXIO") return { status: "rejected", reason: "special_file" };
    return { status: "rejected", reason: "io" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { status: "rejected", reason: "special_file" };
    if (stat.nlink !== 1) return { status: "rejected", reason: "hardlink" };
    if (stat.size > maxBytes) return { status: "rejected", reason: "too_large" };

    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(16 * 1024, maxBytes + 1));
    for (;;) {
      const read = readSync(fd, scratch, 0, Math.min(scratch.length, maxBytes + 1 - total), null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) return { status: "rejected", reason: "too_large" };
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    let content: string;
    try {
      content = UTF8.decode(Buffer.concat(chunks, total));
    } catch {
      return { status: "rejected", reason: "invalid" };
    }
    if (content.includes("\u0000")) return { status: "rejected", reason: "invalid" };
    return { status: "ok", content };
  } catch {
    return { status: "rejected", reason: "io" };
  } finally {
    closeSync(fd);
  }
}

function removeDirNoFollowAt(parentFd: number, name: Buffer, depth = 0): void {
  if (depth > MAX_REMOVE_DEPTH) throw new Error("special_file");
  const dirPath = at(parentFd, name);
  const subFd = openSync(dirPath, DIRECTORY_FLAGS);
  try {
    for (const child of readdirSync(at(subFd), { encoding: "buffer" })) {
      const childPath = at(subFd, child);
      const stat = lstatSync(childPath, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) removeDirNoFollowAt(subFd, child, depth + 1);
      else unlinkSync(childPath);
    }
  } finally {
    closeSync(subFd);
  }
  rmdirSync(dirPath);
}

function clearSandboxEntryAt(dirFd: number, file: string): void {
  const nameBuf = Buffer.from(file);
  const target = at(dirFd, nameBuf);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) removeDirNoFollowAt(dirFd, nameBuf);
  else unlinkSync(target);
}

function openOrResetSovereignDir(home: string): { fd?: number; reason?: string } {
  try { mkdirSync(home, { recursive: true, mode: 0o700 }); } catch { /* checked below */ }
  let fd: number;
  try {
    fd = openSync(home, DIRECTORY_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { reason: code === "ELOOP" ? "symlink" : code === "ENOTDIR" ? "special_file" : "io" };
  }
  for (const segment of ["bot", "sovereign"]) {
    const name = Buffer.from(segment);
    const segPath = at(fd, name);
    try {
      const existing = lstatSync(segPath, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) {
        // Safely unlink hostile symlink or non-directory at bot/ or bot/sovereign without following it.
        unlinkSync(segPath);
      }
      if (!existing || !existing.isDirectory()) {
        mkdirSync(segPath, 0o700);
      }
      const next = openSync(segPath, DIRECTORY_FLAGS);
      closeSync(fd);
      fd = next;
    } catch (error) {
      closeSync(fd);
      const code = (error as NodeJS.ErrnoException).code;
      return { reason: code === "ELOOP" ? "symlink" : code === "ENOTDIR" ? "special_file" : "io" };
    }
  }
  return { fd };
}

function safeWrite(dirFd: number, file: string, content: string, mode: number): void {
  const nameBuf = Buffer.from(file);
  clearSandboxEntryAt(dirFd, file);
  const tmpName = `.tmp-${randomBytes(8).toString("hex")}`;
  const tmpPath = at(dirFd, Buffer.from(tmpName));
  const bytes = Buffer.from(content, "utf8");
  const fd = openSync(tmpPath, WRITE_NEW_FLAGS, mode);
  try {
    for (let written = 0; written < bytes.length;) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    fchmodSync(fd, mode);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(tmpPath, at(dirFd, nameBuf));
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
}

function safeUnlink(dirFd: number, file: string): void {
  clearSandboxEntryAt(dirFd, file);
}

function readChunkedPayload(): string {
  const count = Number(process.env.BOT_STATE_CHUNKS ?? "0");
  if (!Number.isSafeInteger(count) || count < 0 || count > 32) throw new Error("invalid_chunks");
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const chunk = process.env[`BOT_STATE_CHUNK_${i}`];
    if (typeof chunk !== "string") throw new Error("missing_chunk");
    parts.push(chunk);
  }
  return Buffer.from(parts.join(""), "base64").toString("utf8");
}

function runHydrate(home: string): void {
  const parsed = JSON.parse(readChunkedPayload()) as { files?: Record<string, string | null> };
  if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
    throw new Error("invalid_payload");
  }
  const opened = openOrResetSovereignDir(home);
  if (opened.reason || opened.fd === undefined) {
    throw new Error(opened.reason ?? "io");
  }
  try {
    for (const file of ALL_FILES) {
      if (!Object.hasOwn(parsed.files, file)) continue;
      const value = parsed.files[file];
      if (value === null) {
        safeUnlink(opened.fd, file);
        continue;
      }
      if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > LIMITS[file]!) {
        throw new Error("too_large");
      }
      safeWrite(opened.fd, file, value, file === "laws.md" ? 0o400 : 0o600);
    }
  } finally {
    closeSync(opened.fd);
  }
}

function runHarvest(home: string): void {
  const files: Record<string, string> = {};
  const rejected: Array<{ file: string; reason: string }> = [];
  let lawsTampered = false;
  const expectedLawsSha = process.env.BOT_LAWS_SHA256;

  const opened = openSubdirNoFollow(home, ["bot", "sovereign"], false);
  if (opened.reason) {
    rejected.push({ file: "sovereign", reason: opened.reason });
  } else if (opened.fd !== undefined) {
    try {
      // Check for tampering on owner-only laws.md without ever returning sandbox laws.md content.
      const lawsRead = safeRead(opened.fd, "laws.md", LIMITS["laws.md"]!);
      if (lawsRead.status === "rejected") {
        lawsTampered = true;
        rejected.push({ file: "laws.md", reason: "owner_only" });
      } else if (lawsRead.status === "ok") {
        const actualSha = createHash("sha256").update(lawsRead.content, "utf8").digest("hex");
        if (!expectedLawsSha || actualSha !== expectedLawsSha) {
          lawsTampered = true;
          rejected.push({ file: "laws.md", reason: "owner_only" });
        }
      } else if (lawsRead.status === "missing" && expectedLawsSha) {
        lawsTampered = true;
        rejected.push({ file: "laws.md", reason: "owner_only" });
      }

      for (const file of WRITABLE_FILES) {
        const read = safeRead(opened.fd, file, LIMITS[file]!);
        if (read.status === "ok") files[file] = read.content;
        else if (read.status === "rejected") rejected.push({ file, reason: read.reason });
      }
    } finally {
      closeSync(opened.fd);
    }
  }

  const encoded = Buffer.from(JSON.stringify({ files, rejected, lawsTampered }), "utf8").toString("base64");
  process.stdout.write(`${HARVEST_PREFIX}${encoded}\n`);
}

const op = process.env.BOT_STATE_SYNC_OP;
const home = process.env.HOME ?? "/root";

try {
  if (op === "hydrate") runHydrate(home);
  else if (op === "harvest") runHarvest(home);
  else {
    process.stderr.write("invalid_op\n");
    process.exit(1);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "io"}\n`);
  process.exit(1);
}

export {};
