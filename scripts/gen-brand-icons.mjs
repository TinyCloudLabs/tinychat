#!/usr/bin/env node
/**
 * Generate TinyCloud One Ceramic & Obsidian brand assets across macOS Desktop,
 * iOS, Android, Play Store, and Web/PWA from the canonical double-cloud mark.
 *
 * Usage:
 *   NODE_PATH=/path/to/node_modules node scripts/gen-brand-icons.mjs [--target all|desktop|mobile|web]
 *   PLAYWRIGHT_PATH=/path/to/playwright node scripts/gen-brand-icons.mjs
 *
 * Requires Playwright Chromium (`playwright`) and Node built-ins only.
 */
import { deflateSync, inflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP_ICONS = path.join(REPO, "desktop/src-tauri/icons");
const WEB_ICONS = path.join(REPO, "frontend/public/icons");
const MOBILE_ASSETS = path.join(REPO, "mobile/assets");
const ANDROID_RES = path.join(REPO, "mobile/android/app/src/main/res");
const IOS_XCASSETS = path.join(REPO, "mobile/ios/App/App/Assets.xcassets");

const targetArgIdx = process.argv.indexOf("--target");
const TARGET = targetArgIdx >= 0 ? (process.argv[targetArgIdx + 1] ?? "all") : "all";
if (!["all", "desktop", "mobile", "web"].includes(TARGET)) {
  throw new Error(`Unsupported --target "${TARGET}". Use all, desktop, mobile, or web.`);
}

// Canonical double-cloud path from TinyCloudLabs/landing tinycloud-mark.svg.
// Ink bounds: x 108.6..891.4 (w 782.8), y 250.4..800.0 (h 549.6), center (500.0, 525.2).
const MARK_D =
  "M258.1 468.4C259.6 455.6 263 428.6 277.1 396.2C297.9 348.6 333.5 308.9 378.4 282.9C415.5 261.6 457.5 250.3 500.2 250.4C543 250.4 585 261.7 622 283.2C665.1 308.2 699.6 345.9 720.6 391.2C737 426.6 740.5 456.4 742.2 470.4C743.9 484.7 745.2 493.8 750.3 500.5C755.7 507.5 764.1 510.1 778 514.5C789.4 518 806.4 523.3 825.5 536.4C867.1 565 891.8 612.5 891.4 663C891.1 692.2 882.5 720.7 866.5 745.1C850.1 770 833.1 779.9 825.5 783.8C799.6 797.1 762.7 800 732 800H264C236.2 800 201.7 796.6 176.8 784.9C168.5 781 150.4 771 133.3 744.7C117 719.8 108.5 690.7 108.6 661C108.8 612.1 132.6 566.2 172.5 537.8C192.5 523.6 210.7 518 222.5 514.3C236.4 510 244.7 507.3 250 500.1C255.2 493 256.3 483.1 258.1 468.4ZM499.3 396C477.1 396.1 455.4 402.3 436.5 413.9C386.5 444.5 379.9 498.3 378.9 506C376.6 524.1 375.7 523.3 359.5 528.5C353.9 530.3 345.1 533.2 335.4 540.3C315.7 554.8 304.1 577.9 304.3 602.4C304.5 626.5 316.3 653 338.7 663.4C349.7 668.5 363.8 670.8 375.8 670.8H619.2C633.9 670.8 649.8 669.1 662.6 662.7C683.8 652.1 696 625.9 695.7 600.9C695.5 576.9 683.9 554.5 664.6 540.3C654.4 532.8 645.1 530 639 528C622.8 522.9 623.2 522.5 620.9 504.5C620 497.7 613.2 444.3 563.5 413.9C544.2 402 521.9 395.8 499.3 396Z";
const MARK_W = 782.8;
const MARK_CX = 500.0;
const MARK_CY = 525.2;

// Approved Ceramic & Obsidian tokens.
const LIGHT_BG_TOP = "#F5F7FC";
const LIGHT_BG_MID = "#EEF2FA";
const LIGHT_BG_BOT = "#E4E9F5";
const LIGHT_MARK = "#151A2D";
const DARK_BG_TOP = "#191A21";
const DARK_BG_MID = "#15161B";
const DARK_BG_BOT = "#111217";
const DARK_MARK = "#E3E8F6";

function appleSquircle(cx, cy, size, radius) {
  const half = size / 2;
  const x0 = cx - half;
  const y0 = cy - half;
  const x1 = cx + half;
  const y1 = cy + half;
  const r = Math.min(radius, half);
  const p = Math.min(r * 1.16, half);
  const c = p * 0.29;
  const f = (v) => v.toFixed(2);
  return [
    `M ${f(x0 + p)},${f(y0)}`,
    `L ${f(x1 - p)},${f(y0)}`,
    `C ${f(x1 - c)},${f(y0)} ${f(x1)},${f(y0 + c)} ${f(x1)},${f(y0 + p)}`,
    `L ${f(x1)},${f(y1 - p)}`,
    `C ${f(x1)},${f(y1 - c)} ${f(x1 - c)},${f(y1)} ${f(x1 - p)},${f(y1)}`,
    `L ${f(x0 + p)},${f(y1)}`,
    `C ${f(x0 + c)},${f(y1)} ${f(x0)},${f(y1 - c)} ${f(x0)},${f(y1 - p)}`,
    `L ${f(x0)},${f(y0 + p)}`,
    `C ${f(x0)},${f(y0 + c)} ${f(x0 + c)},${f(y0)} ${f(x0 + p)},${f(y0)}`,
    "Z",
  ].join(" ");
}

function markTransform(cx, cy, scale) {
  return `translate(${cx} ${cy}) scale(${scale.toFixed(6)}) translate(${-MARK_CX} ${-MARK_CY})`;
}

function lightCeramicDefs(idSuffix, size, radius, includeShadow = true) {
  const sqOuter = appleSquircle(512, 512, size, radius);
  const sqInner1 = appleSquircle(512, 512, size - 3, radius * ((size - 3) / size));
  const sqInner2 = appleSquircle(512, 512, size - 6, radius * ((size - 6) / size));
  return {
    sqOuter,
    sqInner1,
    sqInner2,
    defs: `
    <clipPath id="sqClipL${idSuffix}"><path d="${sqOuter}"/></clipPath>
    <linearGradient id="bgL${idSuffix}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${LIGHT_BG_TOP}"/>
      <stop offset="52%" stop-color="${LIGHT_BG_MID}"/>
      <stop offset="100%" stop-color="${LIGHT_BG_BOT}"/>
    </linearGradient>
    <radialGradient id="topL${idSuffix}" cx="50%" cy="6%" r="60%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rimOutL${idSuffix}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#D4DCEB" stop-opacity="0.95"/>
      <stop offset="55%" stop-color="#C5CFE3" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="#B3BEDA" stop-opacity="0.98"/>
    </linearGradient>
    <linearGradient id="rimInL${idSuffix}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.96"/>
      <stop offset="42%" stop-color="#FFFFFF" stop-opacity="0.46"/>
      <stop offset="100%" stop-color="#C5CFE3" stop-opacity="0.16"/>
    </linearGradient>${
      includeShadow
        ? `
    <filter id="shadowL${idSuffix}" x="-12%" y="-12%" width="124%" height="132%">
      <feDropShadow dx="0" dy="8" stdDeviation="11" flood-color="${LIGHT_MARK}" flood-opacity="0.10"/>
    </filter>`
        : ""
    }`,
  };
}

function obsidianDefs(idSuffix, size, radius) {
  const sqOuter = appleSquircle(512, 512, size, radius);
  const sqInner1 = appleSquircle(512, 512, size - 3, radius * ((size - 3) / size));
  return {
    sqOuter,
    sqInner1,
    defs: `
    <clipPath id="sqClipD${idSuffix}"><path d="${sqOuter}"/></clipPath>
    <linearGradient id="bgD${idSuffix}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${DARK_BG_TOP}"/>
      <stop offset="48%" stop-color="${DARK_BG_MID}"/>
      <stop offset="100%" stop-color="${DARK_BG_BOT}"/>
    </linearGradient>
    <radialGradient id="topD${idSuffix}" cx="50%" cy="6%" r="58%">
      <stop offset="0%" stop-color="${DARK_MARK}" stop-opacity="0.065"/>
      <stop offset="100%" stop-color="${DARK_MARK}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rimD${idSuffix}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${DARK_MARK}" stop-opacity="0.24"/>
      <stop offset="28%" stop-color="${DARK_MARK}" stop-opacity="0.07"/>
      <stop offset="72%" stop-color="#FFFFFF" stop-opacity="0.03"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.28"/>
    </linearGradient>`,
  };
}

function lightSquircleBody({ size = 824, radius = 185, markScale = 0.765, markY = 506, strokeWidth = 3, idSuffix = "", shadow = true } = {}) {
  const pad = Math.floor((1024 - size) / 2) - 4;
  const span = 1024 - pad * 2;
  const { sqInner1, sqInner2, defs } = lightCeramicDefs(idSuffix, size, radius, shadow);
  const filterAttr = shadow ? ` filter="url(#shadowL${idSuffix})"` : "";
  return {
    defs,
    body: `<g clip-path="url(#sqClipL${idSuffix})">
    <rect x="${pad}" y="${pad}" width="${span}" height="${span}" fill="url(#bgL${idSuffix})"/>
    <rect x="${pad}" y="${pad}" width="${span}" height="${span}" fill="url(#topL${idSuffix})"/>
    <g${filterAttr} transform="${markTransform(512, markY, markScale)}">
      <path d="${MARK_D}" fill="${LIGHT_MARK}"/>
    </g>
    <path d="${sqInner2}" fill="none" stroke="url(#rimInL${idSuffix})" stroke-width="${strokeWidth}"/>
    <path d="${sqInner1}" fill="none" stroke="url(#rimOutL${idSuffix})" stroke-width="${strokeWidth}"/>
  </g>`,
  };
}

function darkSquircleBody({ size = 824, radius = 185, markScale = 0.765, markY = 506, strokeWidth = 3, idSuffix = "" } = {}) {
  const pad = Math.floor((1024 - size) / 2) - 4;
  const span = 1024 - pad * 2;
  const { sqInner1, defs } = obsidianDefs(idSuffix, size, radius);
  return {
    defs,
    body: `<g clip-path="url(#sqClipD${idSuffix})">
    <rect x="${pad}" y="${pad}" width="${span}" height="${span}" fill="url(#bgD${idSuffix})"/>
    <rect x="${pad}" y="${pad}" width="${span}" height="${span}" fill="url(#topD${idSuffix})"/>
    <g transform="${markTransform(512, markY, markScale)}">
      <path d="${MARK_D}" fill="${DARK_MARK}"/>
    </g>
    <path d="${sqInner1}" fill="none" stroke="url(#rimD${idSuffix})" stroke-width="${strokeWidth}"/>
  </g>`,
  };
}

function wrapSvg(defs, body, size = 1024) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="${size}" height="${size}">
  <defs>${defs}
  </defs>
  ${body}
</svg>\n`;
}

function lightFullBleedSvg(markWidthRatio, { shadow = true } = {}) {
  const scale = (1024 * markWidthRatio) / MARK_W;
  const shadowDef = shadow
    ? `\n    <filter id="fbShadow" x="-12%" y="-12%" width="124%" height="132%"><feDropShadow dx="0" dy="8" stdDeviation="11" flood-color="${LIGHT_MARK}" flood-opacity="0.10"/></filter>`
    : "";
  return wrapSvg(
    `
    <linearGradient id="fbBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${LIGHT_BG_TOP}"/>
      <stop offset="52%" stop-color="${LIGHT_BG_MID}"/>
      <stop offset="100%" stop-color="${LIGHT_BG_BOT}"/>
    </linearGradient>
    <radialGradient id="fbTop" cx="50%" cy="6%" r="60%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>${shadowDef}`,
    `<rect width="1024" height="1024" fill="url(#fbBg)"/>
  <rect width="1024" height="1024" fill="url(#fbTop)"/>
  <g${shadow ? ' filter="url(#fbShadow)"' : ""} transform="${markTransform(512, 508, scale)}">
    <path d="${MARK_D}" fill="${LIGHT_MARK}"/>
  </g>`,
  );
}

function darkFullBleedSvg(markWidthRatio) {
  const scale = (1024 * markWidthRatio) / MARK_W;
  return wrapSvg(
    `
    <linearGradient id="fbDarkBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${DARK_BG_TOP}"/>
      <stop offset="48%" stop-color="${DARK_BG_MID}"/>
      <stop offset="100%" stop-color="${DARK_BG_BOT}"/>
    </linearGradient>
    <radialGradient id="fbDarkTop" cx="50%" cy="6%" r="58%">
      <stop offset="0%" stop-color="${DARK_MARK}" stop-opacity="0.065"/>
      <stop offset="100%" stop-color="${DARK_MARK}" stop-opacity="0"/>
    </radialGradient>`,
    `<rect width="1024" height="1024" fill="url(#fbDarkBg)"/>
  <rect width="1024" height="1024" fill="url(#fbDarkTop)"/>
  <g transform="${markTransform(512, 508, scale)}">
    <path d="${MARK_D}" fill="${DARK_MARK}"/>
  </g>`,
  );
}

function tintedFullBleedSvg(markWidthRatio) {
  const scale = (1024 * markWidthRatio) / MARK_W;
  return wrapSvg(
    "",
    `<rect width="1024" height="1024" fill="${DARK_BG_MID}"/>
  <g transform="${markTransform(512, 508, scale)}">
    <path d="${MARK_D}" fill="#FFFFFF"/>
  </g>`,
  );
}

function legacyMaskedLightSvg(shape) {
  const scale = (1024 * 0.64) / MARK_W;
  const clip =
    shape === "circle"
      ? `<circle cx="512" cy="512" r="471"/>`
      : `<path d="${appleSquircle(512, 512, 942, 212)}"/>`;
  return wrapSvg(
    `
    <clipPath id="legacyClip">${clip}</clipPath>
    <linearGradient id="lgBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${LIGHT_BG_TOP}"/>
      <stop offset="52%" stop-color="${LIGHT_BG_MID}"/>
      <stop offset="100%" stop-color="${LIGHT_BG_BOT}"/>
    </linearGradient>
    <radialGradient id="lgTop" cx="50%" cy="6%" r="60%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>`,
    `<g clip-path="url(#legacyClip)">
    <rect width="1024" height="1024" fill="url(#lgBg)"/>
    <rect width="1024" height="1024" fill="url(#lgTop)"/>
    <g transform="${markTransform(512, 508, scale)}">
      <path d="${MARK_D}" fill="${LIGHT_MARK}"/>
    </g>
  </g>`,
  );
}

function foregroundSvg(color, size) {
  const scale = (size * 0.5) / MARK_W;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
  <g transform="${markTransform(size / 2, size / 2, scale)}">
    <path d="${MARK_D}" fill="${color}"/>
  </g>
</svg>\n`;
}

function splashSvg(w, h, bg, fg, ratio) {
  const scale = (Math.min(w, h) * ratio) / MARK_W;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
  <rect width="${w}" height="${h}" fill="${bg}"/>
  <g transform="${markTransform(w / 2, h / 2, scale)}">
    <path d="${MARK_D}" fill="${fg}"/>
  </g>
</svg>\n`;
}

// --- Pure-Node PNG RGBA -> RGB (colorType 2, bitDepth 8, zero alpha) ---
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function pngRgbaToRgb(pngBuf) {
  if (pngBuf.subarray(1, 4).toString("latin1") !== "PNG") throw new Error("Not a PNG buffer");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats = [];
  while (offset < pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = pngBuf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error("Interlaced PNG is not supported");
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8) throw new Error(`Expected 8-bit PNG, got ${bitDepth}-bit`);
  if (colorType === 2) return pngBuf;
  if (colorType !== 6) throw new Error(`Expected RGBA (6) or RGB (2) PNG, got colorType ${colorType}`);

  const raw = inflateSync(Buffer.concat(idats));
  const bpp = 4;
  const strideIn = width * bpp;
  const strideOut = width * 3;
  const recon = Buffer.alloc(height * strideIn);
  const out = Buffer.alloc(height * (1 + strideOut));

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + strideIn)];
    const rowIn = y * (1 + strideIn) + 1;
    const rowRecon = y * strideIn;
    for (let x = 0; x < strideIn; x++) {
      const val = raw[rowIn + x];
      const left = x >= bpp ? recon[rowRecon + x - bpp] : 0;
      const up = y > 0 ? recon[rowRecon - strideIn + x] : 0;
      const upLeft = y > 0 && x >= bpp ? recon[rowRecon - strideIn + x - bpp] : 0;
      let decoded = val;
      if (filter === 1) decoded = (val + left) & 0xff;
      else if (filter === 2) decoded = (val + up) & 0xff;
      else if (filter === 3) decoded = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) decoded = (val + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error(`Unknown PNG filter ${filter}`);
      recon[rowRecon + x] = decoded;
    }
    const rowOut = y * (1 + strideOut);
    out[rowOut] = 0;
    for (let px = 0; px < width; px++) {
      const a = recon[rowRecon + px * 4 + 3];
      if (a !== 255) throw new Error(`Expected fully opaque image, found alpha=${a} at (${px}, ${y})`);
      out[rowOut + 1 + px * 3] = recon[rowRecon + px * 4];
      out[rowOut + 2 + px * 3] = recon[rowRecon + px * 4 + 1];
      out[rowOut + 3 + px * 3] = recon[rowRecon + px * 4 + 2];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(out, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngRgbToRgba(pngBuf) {
  if (pngBuf.subarray(1, 4).toString("latin1") !== "PNG") throw new Error("Not a PNG buffer");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats = [];
  while (offset < pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = pngBuf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error("Interlaced PNG is not supported");
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8) throw new Error(`Expected 8-bit PNG, got ${bitDepth}-bit`);
  if (colorType === 6) return pngBuf;
  if (colorType !== 2) throw new Error(`Expected RGB (2) or RGBA (6) PNG, got colorType ${colorType}`);

  const raw = inflateSync(Buffer.concat(idats));
  const bpp = 3;
  const strideIn = width * bpp;
  const strideOut = width * 4;
  const recon = Buffer.alloc(height * strideIn);
  const out = Buffer.alloc(height * (1 + strideOut));

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + strideIn)];
    const rowIn = y * (1 + strideIn) + 1;
    const rowRecon = y * strideIn;
    for (let x = 0; x < strideIn; x++) {
      const val = raw[rowIn + x];
      const left = x >= bpp ? recon[rowRecon + x - bpp] : 0;
      const up = y > 0 ? recon[rowRecon - strideIn + x] : 0;
      const upLeft = y > 0 && x >= bpp ? recon[rowRecon - strideIn + x - bpp] : 0;
      let decoded = val;
      if (filter === 1) decoded = (val + left) & 0xff;
      else if (filter === 2) decoded = (val + up) & 0xff;
      else if (filter === 3) decoded = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) decoded = (val + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error(`Unknown PNG filter ${filter}`);
      recon[rowRecon + x] = decoded;
    }
    const rowOut = y * (1 + strideOut);
    out[rowOut] = 0;
    for (let px = 0; px < width; px++) {
      out[rowOut + 1 + px * 4] = recon[rowRecon + px * 3];
      out[rowOut + 2 + px * 4] = recon[rowRecon + px * 3 + 1];
      out[rowOut + 3 + px * 4] = recon[rowRecon + px * 3 + 2];
      out[rowOut + 4 + px * 4] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(out, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildIcns(entries) {
  const chunks = entries.map(({ type, data }) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, "ascii");
    h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(entries.length, 4);
  let offset = 6 + 16 * entries.length;
  const dirs = [];
  const blobs = [];
  for (const { size, data } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(data.length, 8);
    dir.writeUInt32LE(offset, 12);
    offset += data.length;
    dirs.push(dir);
    blobs.push(data);
  }
  return Buffer.concat([header, ...dirs, ...blobs]);
}

function writeFile(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  const rel = path.relative(REPO, filePath);
  const size = Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content);
  console.log(`${rel} (${size} bytes)`);
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_PATH) return require(process.env.PLAYWRIGHT_PATH);
  return require("playwright");
}

function writeWebSvgs() {
  const lightFav = lightSquircleBody({ size: 960, radius: 215, markScale: 0.891, markY: 505, strokeWidth: 4, idSuffix: "Fav" });
  const darkFav = darkSquircleBody({ size: 960, radius: 215, markScale: 0.891, markY: 505, strokeWidth: 4, idSuffix: "Fav" });

  writeFile(path.join(WEB_ICONS, "favicon-light.svg"), wrapSvg(lightFav.defs, lightFav.body));
  writeFile(path.join(WEB_ICONS, "favicon-dark.svg"), wrapSvg(darkFav.defs, darkFav.body));
  writeFile(
    path.join(WEB_ICONS, "favicon.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <style>
    .tc-dark { display: none; }
    @media (prefers-color-scheme: dark) {
      .tc-light { display: none; }
      .tc-dark { display: inline; }
    }
  </style>
  <defs>${lightFav.defs}${darkFav.defs}
  </defs>
  <g class="tc-light">${lightFav.body}</g>
  <g class="tc-dark">${darkFav.body}</g>
</svg>\n`,
  );
  writeFile(
    path.join(WEB_ICONS, "tinycloud-logo.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="88 230 824 590"><path fill="currentColor" d="${MARK_D}"/></svg>\n`,
  );
}

function writeMetadataFiles() {
  writeFile(
    path.join(IOS_XCASSETS, "AppIcon.appiconset/Contents.json"),
    JSON.stringify(
      {
        images: [
          {
            filename: "AppIcon-512@2x.png",
            idiom: "universal",
            platform: "ios",
            size: "1024x1024",
          },
          {
            appearances: [{ appearance: "luminosity", value: "dark" }],
            filename: "AppIcon-Dark-512@2x.png",
            idiom: "universal",
            platform: "ios",
            size: "1024x1024",
          },
          {
            appearances: [{ appearance: "luminosity", value: "tinted" }],
            filename: "AppIcon-Tinted-512@2x.png",
            idiom: "universal",
            platform: "ios",
            size: "1024x1024",
          },
        ],
        info: { author: "xcode", version: 1 },
      },
      null,
      2,
    ) + "\n",
  );

  writeFile(
    path.join(IOS_XCASSETS, "Splash.imageset/Contents.json"),
    JSON.stringify(
      {
        images: [
          { idiom: "universal", filename: "splash-2732x2732-2.png", scale: "1x" },
          { idiom: "universal", filename: "splash-2732x2732-1.png", scale: "2x" },
          { idiom: "universal", filename: "splash-2732x2732.png", scale: "3x" },
          {
            appearances: [{ appearance: "luminosity", value: "dark" }],
            idiom: "universal",
            filename: "splash-dark-2732x2732-2.png",
            scale: "1x",
          },
          {
            appearances: [{ appearance: "luminosity", value: "dark" }],
            idiom: "universal",
            filename: "splash-dark-2732x2732-1.png",
            scale: "2x",
          },
          {
            appearances: [{ appearance: "luminosity", value: "dark" }],
            idiom: "universal",
            filename: "splash-dark-2732x2732.png",
            scale: "3x",
          },
        ],
        info: { version: 1, author: "xcode" },
      },
      null,
      2,
    ) + "\n",
  );

  const monoScale = 54 / MARK_W;
  writeFile(
    path.join(ANDROID_RES, "drawable/ic_launcher_monochrome.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group
        android:translateX="54"
        android:translateY="54"
        android:scaleX="${monoScale.toFixed(6)}"
        android:scaleY="${monoScale.toFixed(6)}">
        <group
            android:translateX="${-MARK_CX}"
            android:translateY="${-MARK_CY}">
            <path
                android:fillColor="#FFFFFF"
                android:pathData="${MARK_D}" />
        </group>
    </group>
</vector>
`,
  );
}

async function renderSvg(page, svg, width, height, { omitBackground = true, opaqueRgb = false } = {}) {
  await page.setViewportSize({ width, height });
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:${width}px;height:${height}px;background:transparent;overflow:hidden;}
    svg{display:block;width:${width}px;height:${height}px;}
  </style></head><body>${svg}</body></html>`;
  await page.setContent(html, { waitUntil: "load" });
  const buf = await page.screenshot({ omitBackground, type: "png" });
  return opaqueRgb ? pngRgbaToRgb(buf) : buf;
}

const doDesktop = TARGET === "all" || TARGET === "desktop";
const doMobile = TARGET === "all" || TARGET === "mobile";
const doWeb = TARGET === "all" || TARGET === "web";

if (doWeb) writeWebSvgs();
if (doMobile) writeMetadataFiles();

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });

  const macLightParts = lightSquircleBody({ size: 824, radius: 185, markScale: 0.765, markY: 506, strokeWidth: 3 });
  const macDarkParts = darkSquircleBody({ size: 824, radius: 185, markScale: 0.765, markY: 506, strokeWidth: 3 });
  const macLightSvg = wrapSvg(macLightParts.defs, macLightParts.body);
  const macDarkSvg = wrapSvg(macDarkParts.defs, macDarkParts.body);

  if (doDesktop) {
    const p16 = await renderSvg(page, macLightSvg, 16, 16);
    const p32 = await renderSvg(page, macLightSvg, 32, 32);
    const p48 = await renderSvg(page, macLightSvg, 48, 48);
    const p64 = await renderSvg(page, macLightSvg, 64, 64);
    const p128 = await renderSvg(page, macLightSvg, 128, 128);
    const p256 = await renderSvg(page, macLightSvg, 256, 256);
    const p512 = await renderSvg(page, macLightSvg, 512, 512);
    const p1024 = await renderSvg(page, macLightSvg, 1024, 1024);
    const pDark512 = await renderSvg(page, macDarkSvg, 512, 512);

    writeFile(path.join(DESKTOP_ICONS, "32x32.png"), p32);
    writeFile(path.join(DESKTOP_ICONS, "128x128.png"), p128);
    writeFile(path.join(DESKTOP_ICONS, "128x128@2x.png"), p256);
    writeFile(path.join(DESKTOP_ICONS, "app-icon-light.png"), p512);
    writeFile(path.join(DESKTOP_ICONS, "app-icon-dark.png"), pDark512);
    writeFile(
      path.join(DESKTOP_ICONS, "icon.icns"),
      buildIcns([
        { type: "ic11", data: p32 },
        { type: "ic12", data: p64 },
        { type: "ic07", data: p128 },
        { type: "ic08", data: p256 },
        { type: "ic09", data: p512 },
        { type: "ic10", data: p1024 },
      ]),
    );
    writeFile(
      path.join(DESKTOP_ICONS, "icon.ico"),
      buildIco([
        { size: 16, data: p16 },
        { size: 32, data: p32 },
        { size: 48, data: p48 },
        { size: 256, data: p256 },
      ]),
    );
  }

  if (doMobile) {
    // iOS AppIcon (1024x1024 opaque RGB)
    writeFile(
      path.join(IOS_XCASSETS, "AppIcon.appiconset/AppIcon-512@2x.png"),
      await renderSvg(page, lightFullBleedSvg(0.64), 1024, 1024, { omitBackground: false, opaqueRgb: true }),
    );
    writeFile(
      path.join(IOS_XCASSETS, "AppIcon.appiconset/AppIcon-Dark-512@2x.png"),
      await renderSvg(page, darkFullBleedSvg(0.64), 1024, 1024, { omitBackground: false, opaqueRgb: true }),
    );
    writeFile(
      path.join(IOS_XCASSETS, "AppIcon.appiconset/AppIcon-Tinted-512@2x.png"),
      await renderSvg(page, tintedFullBleedSvg(0.64), 1024, 1024, { omitBackground: false, opaqueRgb: true }),
    );

    // iOS Splash (2732x2732 opaque RGB, 22% width mark)
    const iosSplashLight = await renderSvg(page, splashSvg(2732, 2732, LIGHT_BG_MID, LIGHT_MARK, 0.22), 2732, 2732, {
      omitBackground: false,
      opaqueRgb: true,
    });
    const iosSplashDark = await renderSvg(page, splashSvg(2732, 2732, DARK_BG_MID, DARK_MARK, 0.22), 2732, 2732, {
      omitBackground: false,
      opaqueRgb: true,
    });
    for (const name of ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]) {
      writeFile(path.join(IOS_XCASSETS, `Splash.imageset/${name}`), iosSplashLight);
    }
    for (const name of ["splash-dark-2732x2732.png", "splash-dark-2732x2732-1.png", "splash-dark-2732x2732-2.png"]) {
      writeFile(path.join(IOS_XCASSETS, `Splash.imageset/${name}`), iosSplashDark);
    }

    // Android launcher icons (adaptive light/dark foregrounds + legacy rounded/circle)
    const roundedSvg = legacyMaskedLightSvg("rounded");
    const circleSvg = legacyMaskedLightSvg("circle");
    const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
    for (const [density, scale] of Object.entries(densities)) {
      const fgSize = Math.round(108 * scale);
      writeFile(
        path.join(ANDROID_RES, `mipmap-${density}/ic_launcher_foreground.png`),
        await renderSvg(page, foregroundSvg(LIGHT_MARK, fgSize), fgSize, fgSize),
      );
      writeFile(
        path.join(ANDROID_RES, `mipmap-night-${density}/ic_launcher_foreground.png`),
        await renderSvg(page, foregroundSvg(DARK_MARK, fgSize), fgSize, fgSize),
      );
      const legacySize = Math.round(48 * scale);
      writeFile(
        path.join(ANDROID_RES, `mipmap-${density}/ic_launcher.png`),
        await renderSvg(page, roundedSvg, legacySize, legacySize),
      );
      writeFile(
        path.join(ANDROID_RES, `mipmap-${density}/ic_launcher_round.png`),
        await renderSvg(page, circleSvg, legacySize, legacySize),
      );
    }

    // Android splashes (light + night, opaque RGB)
    const splashes = {
      drawable: [480, 320],
      "drawable-land-mdpi": [480, 320],
      "drawable-land-hdpi": [800, 480],
      "drawable-land-xhdpi": [1280, 720],
      "drawable-land-xxhdpi": [1600, 960],
      "drawable-land-xxxhdpi": [1920, 1280],
      "drawable-port-mdpi": [320, 480],
      "drawable-port-hdpi": [480, 800],
      "drawable-port-xhdpi": [720, 1280],
      "drawable-port-xxhdpi": [960, 1600],
      "drawable-port-xxxhdpi": [1280, 1920],
    };
    for (const [folder, [w, h]] of Object.entries(splashes)) {
      const nightFolder =
        folder === "drawable"
          ? "drawable-night"
          : folder.replace(/^(drawable-(?:land|port))-/, "$1-night-");
      writeFile(
        path.join(ANDROID_RES, `${folder}/splash.png`),
        await renderSvg(page, splashSvg(w, h, LIGHT_BG_MID, LIGHT_MARK, 0.3), w, h, {
          omitBackground: false,
          opaqueRgb: true,
        }),
      );
      writeFile(
        path.join(ANDROID_RES, `${nightFolder}/splash.png`),
        await renderSvg(page, splashSvg(w, h, DARK_BG_MID, DARK_MARK, 0.3), w, h, {
          omitBackground: false,
          opaqueRgb: true,
        }),
      );
    }

    // Play Store icon (512x512 32-bit RGBA opaque Light Ceramic full-bleed).
    // Chromium collapses fully opaque frames to RGB, so explicitly promote to colorType 6 (RGBA, alpha=255).
    writeFile(
      path.join(MOBILE_ASSETS, "play-store-icon.png"),
      pngRgbToRgba(await renderSvg(page, lightFullBleedSvg(0.64), 512, 512, { omitBackground: false, opaqueRgb: false })),
    );
    // Updated canonical vector-raster mark (transparent RGBA)
    writeFile(
      path.join(MOBILE_ASSETS, "tinycloud-mark.png"),
      await renderSvg(
        page,
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="88 230 824 590" width="824" height="590"><path fill="${LIGHT_MARK}" d="${MARK_D}"/></svg>\n`,
        824,
        590,
      ),
    );
  }

  if (doWeb) {
    // Tight 944/1024 squircles align cleanly inside rounded-2xl badges while preserving transparent corners for manifest "any".
    const pwaLightParts = lightSquircleBody({ size: 944, radius: 212, markScale: 0.876, markY: 506, strokeWidth: 3.5, idSuffix: "PwaL" });
    const pwaDarkParts = darkSquircleBody({ size: 944, radius: 212, markScale: 0.876, markY: 506, strokeWidth: 3.5, idSuffix: "PwaD" });
    const pwaLightSvg = wrapSvg(pwaLightParts.defs, pwaLightParts.body);
    const pwaDarkSvg = wrapSvg(pwaDarkParts.defs, pwaDarkParts.body);
    const maskableSvg = lightFullBleedSvg(0.56);
    const appleTouchSvg = lightFullBleedSvg(0.64);

    for (const size of [192, 512]) {
      writeFile(path.join(WEB_ICONS, `pwa-${size}.png`), await renderSvg(page, pwaLightSvg, size, size));
      writeFile(path.join(WEB_ICONS, `pwa-dark-${size}.png`), await renderSvg(page, pwaDarkSvg, size, size));
      writeFile(
        path.join(WEB_ICONS, `maskable-${size}.png`),
        await renderSvg(page, maskableSvg, size, size, { omitBackground: false, opaqueRgb: true }),
      );
    }
    writeFile(
      path.join(WEB_ICONS, "apple-touch-icon-180.png"),
      await renderSvg(page, appleTouchSvg, 180, 180, { omitBackground: false, opaqueRgb: true }),
    );
  }

  await page.close();
} finally {
  await browser.close();
}
