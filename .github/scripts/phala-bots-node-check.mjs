// Decide whether a Phala node can host another server of the bots app, before deploy-bots-phala.yml creates one there.
//
// A new bots server is a replica of the running one: the same app id, on another node. The gateway takes its sealing
// key and the "TinyCloud One" approval key from the key service by app id (bots/src/dstack-key.ts), so a node is a fit
// only when one of its key services gives this app the same key the running server's key service gives it. The check
// compares the key services' public keys for this app id, which Phala serves for exactly this purpose. It also requires
// the pinned production OS image on the node and a free server slot.
//
// Usage (from the deploy-tools directory, where @phala/cloud is installed):
//   PHALA_CLOUD_API_KEY=... PHALA_CVM_ID=<running bots CVM> TARGET_NODE=<node name> \
//   PHALA_OS_IMAGE=dstack-0.5.12 PHALA_OS_IMAGE_HASH=<hash> node phala-bots-node-check.mjs
// Prints {"teepodId": <number>, "node": "<name>", "kms": "<key service>"} on success; exits 1 with the reason otherwise.

import { pathToFileURL } from "node:url";

/**
 * The fit of one node, from data already read. Pure, so the workflow tests it without Phala.
 * @param {object} input
 * @param {string} input.nodeName     the node to place the server on
 * @param {Array<object>} input.nodes the `nodes` of GET /teepods/available
 * @param {Array<object>} input.kmsList the `kms_list` of GET /teepods/available
 * @param {string} input.osImage      the pinned production OS image name
 * @param {string} input.osImageHash  its hash
 * @param {string} input.sourcePubkey this app's key-service public key on the running server
 * @param {Record<string, string | null>} input.nodePubkeys this app's public key per key-service reference of the node
 * @returns {{ ok: true, teepodId: number, node: string, kms: string } | { ok: false, reason: string }}
 */
export function checkNodeFit({ nodeName, nodes, kmsList, osImage, osImageHash, sourcePubkey, nodePubkeys }) {
  const wanted = String(nodeName ?? "").trim().toLowerCase();
  if (!wanted) return { ok: false, reason: "No node was named" };
  const matches = (nodes ?? []).filter(n => String(n.name).toLowerCase() === wanted);
  if (matches.length === 0) {
    const names = (nodes ?? []).map(n => n.name).sort().join(", ") || "none";
    return { ok: false, reason: `Node ${nodeName} is not offered to this workspace. Offered: ${names}` };
  }
  if (matches.length > 1) return { ok: false, reason: `Node name ${nodeName} matches ${matches.length} nodes` };
  const node = matches[0];

  const image = (node.images ?? []).find(i => i.name === osImage && i.is_dev === false);
  if (!image) {
    const offered = (node.images ?? []).filter(i => i.is_dev === false).map(i => i.name).join(", ") || "none";
    return { ok: false, reason: `Node ${node.name} does not offer the production OS image ${osImage}. It offers: ${offered}` };
  }
  if (image.os_image_hash && image.os_image_hash !== osImageHash) {
    return { ok: false, reason: `Node ${node.name} offers ${osImage} with hash ${image.os_image_hash}, not ${osImageHash}` };
  }
  if (!(node.remaining_cvm_slots > 0)) return { ok: false, reason: `Node ${node.name} has no free server slot` };

  if (!sourcePubkey) return { ok: false, reason: "The running bots server's key service gave no public key for this app" };
  const refs = node.kms_list ?? [];
  const same = refs.find(ref => nodePubkeys?.[ref] && nodePubkeys[ref] === sourcePubkey);
  if (!same) {
    const label = refs.map(ref => kmsLabel(ref, kmsList)).join(", ") || "none";
    return {
      ok: false,
      reason: `Node ${node.name} takes its keys from ${label}, which gives this app other keys than the running server has. ` +
        "A bots server there would get a new sealing key and a new TinyCloud One approval key; pick a node on the same key service",
    };
  }
  return { ok: true, teepodId: node.teepod_id, node: node.name, kms: kmsLabel(same, kmsList) };
}

/** The slug of a key service reference (an id or a slug), for messages and API paths. */
export function kmsLabel(ref, kmsList) {
  const kms = (kmsList ?? []).find(k => k.id === ref || k.slug === ref);
  return kms?.slug || String(ref);
}

async function main() {
  const { PHALA_CLOUD_API_KEY: apiKey, PHALA_CVM_ID: cvmId, TARGET_NODE: nodeName } = process.env;
  const { PHALA_OS_IMAGE: osImage, PHALA_OS_IMAGE_HASH: osImageHash } = process.env;
  if (!apiKey || !cvmId || !nodeName || !osImage || !osImageHash) {
    console.error("PHALA_CLOUD_API_KEY, PHALA_CVM_ID, TARGET_NODE, PHALA_OS_IMAGE and PHALA_OS_IMAGE_HASH are required");
    process.exit(1);
  }
  const { createClient, getCvmInfo, getAvailableNodes, getAppEnvEncryptPubKey } = await import("@phala/cloud");
  const client = createClient({ apiKey });

  const cvm = await getCvmInfo(client, { id: cvmId });
  const appId = cvm?.app_id;
  if (!/^[0-9a-f]{40}$/.test(appId ?? "")) {
    console.error("The running bots server has no app id");
    process.exit(1);
  }
  const sourceKms = cvm.kms_info?.slug || (cvm.kms_info?.id != null ? String(cvm.kms_info.id) : "phala");
  const pubkeyOf = async kms => {
    try {
      return (await getAppEnvEncryptPubKey(client, { kms, app_id: appId })).public_key;
    } catch {
      return null; // A key service that refuses this app gives it no key.
    }
  };

  const available = await getAvailableNodes(client, { schema: false });
  const node = (available.nodes ?? []).find(n => String(n.name).toLowerCase() === nodeName.trim().toLowerCase());
  const nodePubkeys = {};
  for (const ref of node?.kms_list ?? []) nodePubkeys[ref] = await pubkeyOf(kmsLabel(ref, available.kms_list));

  const fit = checkNodeFit({
    nodeName,
    nodes: available.nodes,
    kmsList: available.kms_list,
    osImage,
    osImageHash,
    sourcePubkey: await pubkeyOf(sourceKms),
    nodePubkeys,
  });
  if (!fit.ok) {
    console.error(fit.reason);
    process.exit(1);
  }
  const { ok: _ok, ...result } = fit;
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`Could not check the node: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
