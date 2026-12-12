import { inflateSync, strFromU8, unzipSync, unzlibSync } from "fflate";

export const MAX_VAULT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_EXTRACTED_CHARS = 120_000;
export const EXCERPT_CHARS = 280;

export type VaultExtractionStatus = "extracted" | "metadata_only";

export interface VaultFileInput {
  name: string;
  type?: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text?(): Promise<string>;
}

export interface ExtractedVaultFile {
  extractedText: string;
  excerpt: string;
  extractionStatus: VaultExtractionStatus;
  truncated: boolean;
  mimeType: string;
  sizeBytes: number;
}

export class VaultFileSizeError extends Error {
  readonly code = "file_too_large";
  constructor(readonly sizeBytes: number, readonly maxBytes: number = MAX_VAULT_FILE_BYTES) {
    super(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB upload limit`);
    this.name = "VaultFileSizeError";
  }
}

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "yaml",
  "yml",
  "xml",
  "log",
  "rst",
  "org",
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function guessMimeType(name: string, rawType?: string): string {
  const trimmed = rawType?.trim();
  if (trimmed) return trimmed;
  switch (extensionOf(name)) {
    case "md":
    case "markdown":
      return "text/markdown";
    case "csv":
      return "text/csv";
    case "json":
      return "application/json";
    case "pdf":
      return "application/pdf";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    default:
      return "text/plain";
  }
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'");
}

function stripTagsAndDecode(xmlFragment: string): string {
  return decodeXmlEntities(xmlFragment.replace(/<[^>]+>/g, ""));
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g;
  for (const match of xml.matchAll(siRe)) {
    const inner = match[1] ?? "";
    const texts: string[] = [];
    const tRe = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;
    for (const tMatch of inner.matchAll(tRe)) {
      texts.push(decodeXmlEntities(tMatch[1] ?? ""));
    }
    out.push(texts.join(""));
  }
  return out;
}

function columnIndexFromRef(cellRef: string): number {
  const letters = /^[A-Za-z]+/.exec(cellRef)?.[0]?.toUpperCase() ?? "";
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, index - 1);
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function extractXlsxText(bytes: Uint8Array): string {
  const entries = unzipSync(bytes);
  const decoder = (name: string) => {
    const data = entries[name];
    return data ? strFromU8(data) : undefined;
  };
  const sharedXml = decoder("xl/sharedStrings.xml");
  const sharedStrings = sharedXml ? parseSharedStrings(sharedXml) : [];

  const sheetNames: string[] = [];
  const workbookXml = decoder("xl/workbook.xml");
  if (workbookXml) {
    for (const m of workbookXml.matchAll(/<(?:\w+:)?sheet\b[^>]*\bname="([^"]*)"/g)) {
      sheetNames.push(decodeXmlEntities(m[1] ?? ""));
    }
  }

  const sheetPaths = Object.keys(entries)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(/(\d+)\.xml$/.exec(a)?.[1] ?? "0", 10);
      const nb = Number.parseInt(/(\d+)\.xml$/.exec(b)?.[1] ?? "0", 10);
      return na - nb;
    });

  const sections: string[] = [];
  sheetPaths.forEach((sheetPath, idx) => {
    const xml = decoder(sheetPath);
    if (!xml) return;
    const rows: string[][] = [];
    let maxCols = 0;

    const rowRe = /<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g;
    for (const rowMatch of xml.matchAll(rowRe)) {
      const rowBody = rowMatch[1] ?? "";
      const rowCells: string[] = [];
      const cellRe = /<(?:\w+:)?c\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
      for (const cellMatch of rowBody.matchAll(cellRe)) {
        const attrs = cellMatch[1] ?? "";
        const inner = cellMatch[2] ?? "";
        const ref = /\br="([^"]+)"/.exec(attrs)?.[1];
        const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
        const colIdx = ref ? columnIndexFromRef(ref) : rowCells.length;

        let val: string;
        if (cellType === "inlineStr") {
          val = stripTagsAndDecode(inner);
        } else {
          const vMatch = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? "") : "";
          if (cellType === "s") {
            const si = Number.parseInt(rawVal, 10);
            val = Number.isFinite(si) && sharedStrings[si] !== undefined ? sharedStrings[si]! : rawVal;
          } else if (cellType === "b") {
            val = rawVal === "1" ? "TRUE" : "FALSE";
          } else {
            val = rawVal;
          }
        }

        while (rowCells.length <= colIdx) rowCells.push("");
        rowCells[colIdx] = escapeMarkdownCell(val);
      }

      if (rowCells.some((c) => c.length > 0)) {
        maxCols = Math.max(maxCols, rowCells.length);
        rows.push(rowCells);
      }
    }

    if (rows.length === 0 || maxCols === 0) return;
    const padded = rows.map((r) => {
      const next = [...r];
      while (next.length < maxCols) next.push("");
      return next;
    });
    const header = padded[0]!;
    const separator = header.map(() => "---");
    const lines = [
      `## ${sheetNames[idx] || `Sheet ${idx + 1}`}`,
      `| ${header.join(" | ")} |`,
      `| ${separator.join(" | ")} |`,
      ...padded.slice(1).map((r) => `| ${r.join(" | ")} |`),
    ];
    sections.push(lines.join("\n"));
  });

  return sections.join("\n\n");
}

function extractDocxText(bytes: Uint8Array): string {
  const entries = unzipSync(bytes);
  const docBytes = entries["word/document.xml"];
  if (!docBytes) return "";
  const xml = strFromU8(docBytes);
  const paragraphs: string[] = [];
  for (const pMatch of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const inner = pMatch[1] ?? "";
    const parts: string[] = [];
    for (const token of inner.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g)) {
      if (token[0].startsWith("<w:tab")) parts.push("\t");
      else if (token[0].startsWith("<w:br")) parts.push("\n");
      else parts.push(decodeXmlEntities(token[1] ?? ""));
    }
    const line = parts.join("").trim();
    if (line) paragraphs.push(line);
  }
  return paragraphs.join("\n\n");
}

function decodePdfLiteralString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      bytes.push(raw.charCodeAt(i) & 0xff);
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i++;
    if (next === "\n") continue;
    if (next === "\r") {
      if (raw[i + 1] === "\n") i++;
      continue;
    }
    if (next >= "0" && next <= "7") {
      let oct = next;
      if (raw[i + 1] && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") oct += raw[++i];
      if (raw[i + 1] && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") oct += raw[++i];
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      continue;
    }
    switch (next) {
      case "n":
        bytes.push(10);
        break;
      case "r":
        bytes.push(13);
        break;
      case "t":
        bytes.push(9);
        break;
      case "b":
        bytes.push(8);
        break;
      case "f":
        bytes.push(12);
        break;
      default:
        bytes.push(next.charCodeAt(0) & 0xff);
    }
  }
  return decodePdfByteText(new Uint8Array(bytes));
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    const parsed = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    bytes[i] = Number.isFinite(parsed) ? parsed : 32;
  }
  return decodePdfByteText(bytes);
}

function decodePdfByteText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function extractTextFromPdfContentStream(content: string): string {
  const chunks: string[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  const blocks = [...content.matchAll(btRe)].map((m) => m[1] ?? "");
  const targets = blocks.length > 0 ? blocks : [content];

  for (const block of targets) {
    let i = 0;
    const len = block.length;
    const pushClean = (s: string) => {
      if (s) chunks.push(s);
    };

    while (i < len) {
      const ch = block[i]!;
      if (ch === "(") {
        i++;
        let depth = 1;
        let literal = "";
        while (i < len && depth > 0) {
          const cur = block[i]!;
          if (cur === "\\") {
            literal += cur;
            if (i + 1 < len) literal += block[++i];
          } else if (cur === "(") {
            depth++;
            literal += cur;
          } else if (cur === ")") {
            depth--;
            if (depth > 0) literal += cur;
          } else {
            literal += cur;
          }
          i++;
        }
        // Only accept string if followed soon by Tj / ' / "
        const tail = block.slice(i, i + 16).trimStart();
        if (/^(?:Tj|'|"|\*)/.test(tail)) {
          pushClean(decodePdfLiteralString(literal));
        }
        continue;
      }
      if (ch === "[") {
        // TJ array
        const start = i + 1;
        let depthArr = 1;
        i++;
        while (i < len && depthArr > 0) {
          if (block[i] === "(") {
            i++;
            let d = 1;
            while (i < len && d > 0) {
              if (block[i] === "\\") i += 2;
              else {
                if (block[i] === "(") d++;
                else if (block[i] === ")") d--;
                i++;
              }
            }
            continue;
          }
          if (block[i] === "[") depthArr++;
          else if (block[i] === "]") depthArr--;
          i++;
        }
        const arrayBody = block.slice(start, Math.max(start, i - 1));
        const tail = block.slice(i, i + 16).trimStart();
        if (/^TJ\b/.test(tail)) {
          let j = 0;
          const parts: string[] = [];
          while (j < arrayBody.length) {
            if (arrayBody[j] === "(") {
              j++;
              let d = 1;
              let lit = "";
              while (j < arrayBody.length && d > 0) {
                const cur = arrayBody[j]!;
                if (cur === "\\") {
                  lit += cur;
                  if (j + 1 < arrayBody.length) lit += arrayBody[++j];
                } else if (cur === "(") {
                  d++;
                  lit += cur;
                } else if (cur === ")") {
                  d--;
                  if (d > 0) lit += cur;
                } else {
                  lit += cur;
                }
                j++;
              }
              parts.push(decodePdfLiteralString(lit));
            } else if (arrayBody[j] === "<" && arrayBody[j + 1] !== "<") {
              const end = arrayBody.indexOf(">", j + 1);
              if (end > j) {
                parts.push(decodePdfHexString(arrayBody.slice(j + 1, end)));
                j = end + 1;
              } else {
                j++;
              }
            } else {
              const numMatch = /^-?\d+(?:\.\d+)?/.exec(arrayBody.slice(j));
              if (numMatch) {
                const kern = Number.parseFloat(numMatch[0]);
                if (kern <= -120) parts.push(" ");
                j += numMatch[0].length;
              } else {
                j++;
              }
            }
          }
          pushClean(parts.join(""));
        }
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i) {
          const hex = block.slice(i + 1, end);
          i = end + 1;
          const tail = block.slice(i, i + 16).trimStart();
          if (/^(?:Tj|'|"|\*)/.test(tail)) {
            pushClean(decodePdfHexString(hex));
          }
          continue;
        }
      }
      if (block.slice(i, i + 2) === "T*" || /^\s*T[dD]\b/.test(block.slice(i, i + 10))) {
        chunks.push("\n");
      }
      i++;
    }
    chunks.push("\n");
  }

  return chunks
    .join(" ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function extractPdfText(bytes: Uint8Array): string {
  // Decode raw PDF structurally as latin1 so byte offsets stay 1:1 with character indices.
  let latin = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    const slice = bytes.subarray(i, Math.min(i + 8192, bytes.length));
    latin += String.fromCharCode(...slice);
  }
  if (/\/Encrypt\b/.test(latin)) return "";

  const outputs: string[] = [];
  const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\n?endstream/g;
  for (const match of latin.matchAll(streamRe)) {
    const dict = match[1] ?? "";
    const streamStr = match[2] ?? "";
    const isFlate = /\/FlateDecode\b/.test(dict);
    let content = streamStr;
    if (isFlate) {
      const rawBytes = new Uint8Array(streamStr.length);
      for (let i = 0; i < streamStr.length; i++) rawBytes[i] = streamStr.charCodeAt(i) & 0xff;
      try {
        content = strFromU8(unzlibSync(rawBytes), true);
      } catch {
        try {
          content = strFromU8(inflateSync(rawBytes), true);
        } catch {
          continue;
        }
      }
    }
    if (/\b(?:Tj|TJ)\b/.test(content)) {
      const parsed = extractTextFromPdfContentStream(content);
      if (parsed) outputs.push(parsed);
    }
  }

  if (outputs.length === 0 && /\b(?:Tj|TJ)\b/.test(latin)) {
    const fallback = extractTextFromPdfContentStream(latin);
    if (fallback) outputs.push(fallback);
  }

  const joined = outputs.join("\n\n").trim();
  // Reject binary garbage if PDF used custom CMap glyphs without readable ASCII/Unicode.
  const printable = joined.replace(/[^\p{L}\p{N}\p{P}\p{Z}\n]/gu, "").length;
  if (joined.length === 0 || printable / Math.max(1, joined.length) < 0.6) {
    return "";
  }
  return joined;
}

function makeExcerpt(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= EXCERPT_CHARS) return singleLine;
  return `${singleLine.slice(0, EXCERPT_CHARS - 1).trimEnd()}…`;
}

function finalizeText(raw: string, mimeType: string, sizeBytes: number): ExtractedVaultFile {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return {
      extractedText: "",
      excerpt: "",
      extractionStatus: "metadata_only",
      truncated: false,
      mimeType,
      sizeBytes,
    };
  }
  const truncated = normalized.length > MAX_EXTRACTED_CHARS;
  const extractedText = truncated ? normalized.slice(0, MAX_EXTRACTED_CHARS) : normalized;
  return {
    extractedText,
    excerpt: makeExcerpt(extractedText),
    extractionStatus: "extracted",
    truncated,
    mimeType,
    sizeBytes,
  };
}

export async function extractFileText(file: VaultFileInput): Promise<ExtractedVaultFile> {
  if (file.size > MAX_VAULT_FILE_BYTES) {
    throw new VaultFileSizeError(file.size, MAX_VAULT_FILE_BYTES);
  }
  const ext = extensionOf(file.name);
  const mimeType = guessMimeType(file.name, file.type);

  if (
    TEXT_EXTENSIONS.has(ext) ||
    mimeType.startsWith("text/") ||
    mimeType === "application/json"
  ) {
    const raw =
      typeof file.text === "function"
        ? await file.text()
        : new TextDecoder("utf-8", { fatal: false }).decode(await file.arrayBuffer());
    return finalizeText(raw, mimeType, file.size);
  }

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (ext === "xlsx" || mimeType.includes("spreadsheetml")) {
    try {
      return finalizeText(extractXlsxText(bytes), mimeType, file.size);
    } catch {
      return finalizeText("", mimeType, file.size);
    }
  }

  if (ext === "docx" || mimeType.includes("wordprocessingml")) {
    try {
      return finalizeText(extractDocxText(bytes), mimeType, file.size);
    } catch {
      return finalizeText("", mimeType, file.size);
    }
  }

  if (ext === "pdf" || mimeType === "application/pdf") {
    try {
      return finalizeText(extractPdfText(bytes), mimeType, file.size);
    } catch {
      return finalizeText("", mimeType, file.size);
    }
  }

  return finalizeText("", mimeType, file.size);
}
