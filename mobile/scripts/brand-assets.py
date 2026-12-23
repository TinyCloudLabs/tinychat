#!/usr/bin/env python3
"""Generate TinyCloud One Ceramic & Obsidian icons and splashes for iOS, Android, Play Store, and Web/PWA.

Delegates to scripts/gen-brand-icons.mjs so all platforms share the exact canonical double-cloud
mark (TinyCloudLabs/landing tinycloud-mark.svg) and approved Ceramic & Obsidian palette:
  Light Ceramic: #F5F7FC -> #EEF2FA -> #E4E9F5 with #151A2D double-cloud mark
  Obsidian Mark: #191A21 -> #15161B -> #111217 with #E3E8F6 double-cloud mark
  iOS Tinted:    #15161B opaque ground with #FFFFFF double-cloud mark

Run with Playwright Chromium available on NODE_PATH or PLAYWRIGHT_PATH:
  python3 mobile/scripts/brand-assets.py [--target mobile|web|desktop|all]
"""
from pathlib import Path
import subprocess
import sys

SCRIPT = Path(__file__).resolve().parent.parent.parent / "scripts" / "gen-brand-icons.mjs"


def main() -> int:
    target = "mobile"
    args = sys.argv[1:]
    if "--target" in args:
        idx = args.index("--target")
        if idx + 1 >= len(args):
            print("error: --target requires a value (all|desktop|mobile|web)", file=sys.stderr)
            return 2
        target = args[idx + 1]
    elif args:
        print(f"error: unknown arguments: {' '.join(args)}", file=sys.stderr)
        return 2
    return subprocess.run(["node", str(SCRIPT), "--target", target], check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
