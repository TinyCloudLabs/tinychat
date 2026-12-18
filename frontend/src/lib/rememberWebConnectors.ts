import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { getConnectorStartupSummary } from "./connectors/connectorStore";
import { CONNECTORS } from "./connectors/registry";
import { readHomeFeatures, rememberHomeFeature, sessionCoversHomeFeature } from "./homeFeatures";

const KNOWN_CONNECTOR_IDS = new Set<string>(CONNECTORS.map(({ id }) => id));

/** Recover device knowledge from an existing covering session, using only its connected-source records. */
export async function rememberExistingWebConnectors(
  store: Pick<Storage, "getItem" | "setItem"> | null,
  tcw: TinyCloudWeb,
  address: string,
): Promise<void> {
  if (!store || readHomeFeatures(store, address).includes("connectors") || !sessionCoversHomeFeature(tcw, "connectors", address)) return;
  try {
    const result = await getConnectorStartupSummary(tcw);
    if (!result.ok) return;
    for (const [id, conn] of Object.entries(result.data.connections)) {
      if (KNOWN_CONNECTOR_IDS.has(id) && conn.status === "connected") {
        rememberHomeFeature(store, address, "connectors");
        return;
      }
    }
  } catch {
    // An unreadable record leaves the device flag unset. Opening Connectors can confirm use later.
  }
}
