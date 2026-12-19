export const OPENKEY_ORIGIN = new URL(import.meta.env.VITE_OPENKEY_HOST || "https://openkey.so").origin;
export const OPENKEY_EMBED_PROTOCOL_VERSION = 1 as const;

const ONE_TAP_APPROVAL_PATH_RE = /^\/a\/[a-z2-7]{26}$/;
const APPROVAL_CODE_URL_RE = /^https?:\/\//i;
const MAX_APPROVAL_CODE_LENGTH = 12_000;
const MIN_APPROVAL_CODE_LENGTH = 4;

export type OpenKeyApprovalMessage =
  | { type: "openkey:approval:ready"; protocolVersion: 1; requestId: string }
  | { type: "openkey:approval:resize"; protocolVersion: 1; requestId: string; height: number }
  | { type: "openkey:approval:close"; protocolVersion: 1; requestId: string }
  | {
      type: "openkey:approval:result";
      protocolVersion: 1;
      requestId: string;
      outcome: "approved" | "declined";
      code?: string;
      shortCode?: string;
      fullCode?: string;
    };

export function isValidApprovalCode(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.length >= MIN_APPROVAL_CODE_LENGTH &&
    trimmed.length <= MAX_APPROVAL_CODE_LENGTH &&
    !/\s/.test(trimmed) &&
    !APPROVAL_CODE_URL_RE.test(trimmed)
  );
}

function isLocalHttpOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

export function isEmbeddableOpenKeyApprovalUrl(rawUrl: string, openkeyOrigin: string = OPENKEY_ORIGIN): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.origin !== openkeyOrigin) return false;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHttpOrigin(openkeyOrigin))) {
    return false;
  }
  if (url.pathname === "/delegate") {
    return !url.searchParams.has("transportVersion") && !url.hash.startsWith("#tv");
  }
  return ONE_TAP_APPROVAL_PATH_RE.test(url.pathname);
}

export function buildOpenKeyApprovalEmbedUrl(rawUrl: string, parentOrigin: string, requestId: string): string {
  const url = new URL(rawUrl);
  url.searchParams.set("embed", "1");
  url.searchParams.set("origin", parentOrigin);
  url.searchParams.set("requestId", requestId);
  return url.toString();
}

export function parseOpenKeyApprovalMessage(data: unknown, expectedRequestId: string): OpenKeyApprovalMessage | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const proto: unknown = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return null;

  const record = data as Record<string, unknown>;
  if (record.protocolVersion !== OPENKEY_EMBED_PROTOCOL_VERSION) return null;
  if (typeof record.requestId !== "string" || record.requestId !== expectedRequestId) return null;

  switch (record.type) {
    case "openkey:approval:ready":
      return { type: "openkey:approval:ready", protocolVersion: 1, requestId: expectedRequestId };
    case "openkey:approval:close":
      return { type: "openkey:approval:close", protocolVersion: 1, requestId: expectedRequestId };
    case "openkey:approval:resize": {
      const height = record.height;
      if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return null;
      return { type: "openkey:approval:resize", protocolVersion: 1, requestId: expectedRequestId, height };
    }
    case "openkey:approval:result": {
      if (record.outcome !== "approved" && record.outcome !== "declined") return null;
      const result: OpenKeyApprovalMessage = {
        type: "openkey:approval:result",
        protocolVersion: 1,
        requestId: expectedRequestId,
        outcome: record.outcome,
      };
      if (typeof record.code === "string") result.code = record.code;
      if (typeof record.shortCode === "string") result.shortCode = record.shortCode;
      if (typeof record.fullCode === "string") result.fullCode = record.fullCode;
      return result;
    }
    default:
      return null;
  }
}
