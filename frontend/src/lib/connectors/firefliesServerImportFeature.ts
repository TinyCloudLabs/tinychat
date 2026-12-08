// Opt-in flag for reading Fireflies server-imported KV-only records in Library.
// OFF by default until the release go-ahead after per-secret keys (TC-3284) and terminal grants (TC-3810) are live.

import { fetchServerInfo } from "../serverInfo";

export interface FirefliesServerImportCapabilities {
  firefliesServerImport?: boolean;
}

/** Exact-match "true" on the Vite env AND an explicit backend server-info capability; either alone is off. */
export function firefliesServerImportEnabled(
  env: Record<string, unknown> = readViteEnv(),
  capabilities?: FirefliesServerImportCapabilities | null,
): boolean {
  return (
    env.VITE_FIREFLIES_SERVER_IMPORT_ENABLED === "true" &&
    capabilities?.firefliesServerImport === true
  );
}

/**
 * Fetch the backend's `/api/server-info` capability flag. Tolerates any network or JSON error by
 * failing closed (`{ firefliesServerImport: false }`).
 */
export async function fetchFirefliesServerImportCapability(
  backendUrl: string,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<FirefliesServerImportCapabilities> {
  const body = await fetchServerInfo(backendUrl, { fetchImpl, signal });
  return { firefliesServerImport: body?.capabilities?.firefliesServerImport === true };
}

function readViteEnv(): Record<string, unknown> {
  try {
    return (import.meta.env ?? {}) as Record<string, unknown>;
  } catch {
    // No Vite env injection in this runtime (bun unit tests) — flag is off.
    return {};
  }
}
