import { closeSync, constants, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { dlopen, FFIType } from "bun:ffi";

const LOCK_EXCLUSIVE = 2;
const LOCK_NONBLOCKING = 4;

/**
 * One gateway per state dir. The check-and-set, used-CID ledger and SDK queues are in-process, so a second writer on the
 * same directory is refused at start rather than allowed to race them. flock is released by the kernel if the process dies.
 */
export function lockStateDir(dir: string, reason: string): number {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = openSync(join(dir, ".writer.lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    try {
      if (libc.symbols.flock(lock, LOCK_EXCLUSIVE | LOCK_NONBLOCKING) !== 0) throw new Error(reason);
    } finally { libc.close(); }
    return lock;
  } catch (error) {
    closeSync(lock);
    throw error;
  }
}
