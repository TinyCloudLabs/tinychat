// Start moving a running CVM to the pinned dstack OS image.
//
// `phala deploy --cvm-id` keeps a running CVM's OS image: its --image only applies when it creates a CVM. Phala changes
// the image of an existing CVM only through its OS image update (PATCH /cvms/{id}/os-image), which shuts the CVM down,
// swaps the image and starts it again. This checks that Phala offers the pinned image, with the pinned hash, for this
// CVM, then starts that update. The workflow waits for the CVM to run on the pinned image before it deploys.
//
// Env: PHALA_CLOUD_API_KEY, PHALA_CVM_ID, PHALA_OS_IMAGE, PHALA_OS_IMAGE_HASH.

import { createClient, getAvailableOsImages, updateOsImage } from "@phala/cloud";

const apiKey = process.env.PHALA_CLOUD_API_KEY;
const id = process.env.PHALA_CVM_ID;
const name = process.env.PHALA_OS_IMAGE;
const hash = process.env.PHALA_OS_IMAGE_HASH;
if (!apiKey || !id || !name || !hash) {
  console.error("PHALA_CLOUD_API_KEY, PHALA_CVM_ID, PHALA_OS_IMAGE and PHALA_OS_IMAGE_HASH are required");
  process.exit(1);
}

const bare = (value) => (value ?? "").toLowerCase().replace(/^0x/, "");

const client = createClient({ apiKey });
const offered = (await getAvailableOsImages(client, { id })).flatMap((version) => (version.prod ? [version.prod] : []));
const pinned = offered.find((image) => image.name === name);
if (!pinned || bare(pinned.os_image_hash) !== bare(hash)) {
  const list = offered.map((image) => `${image.name} (${image.os_image_hash ?? "no hash"})`).join(", ") || "none";
  console.error(`Phala does not offer ${name} with hash ${hash} for this CVM. Offered: ${list}`);
  process.exit(1);
}
if (pinned.is_current) {
  console.log(`The CVM is already on ${name}.`);
  process.exit(0);
}
await updateOsImage(client, { id, os_image_name: name });
console.log(`Started the move to ${name}.`);
