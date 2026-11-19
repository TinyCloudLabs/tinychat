// Reads `kubectl get -o json` lists on stdin, one after another, and prints who may create pods in the sandbox
// namespace through RBAC. Exits 1 when anyone beyond this service's account and the library's sweeper may. The deploy
// workflow runs it in the service container:
//
//   { kubectl get roles,rolebindings -n sandboxes -o json; kubectl get clusterroles,clusterrolebindings -o json; } |
//     kubectl exec -i -n bots-regular deploy/bots-regular -c service -- bun scripts/pod-creators.ts

import { ALLOWED_POD_CREATORS, podCreators } from "../src/pod-creators";

const text = await Bun.stdin.text();
const items: unknown[] = [];
// The lists arrive as concatenated JSON documents; each starts with "{" at the start of a line.
for (const document of text.split(/\n(?=\{)/)) {
  const list: unknown = JSON.parse(document);
  if (list && typeof list === "object" && "items" in list && Array.isArray(list.items)) items.push(...list.items);
}
const subjects = podCreators(items, process.env.BOTS_REGULAR_NAMESPACE?.trim() || "sandboxes");
const others = subjects.filter(subject => !ALLOWED_POD_CREATORS.includes(subject));
for (const subject of subjects) console.log(`${others.includes(subject) ? "NOT ALLOWED" : "allowed    "} ${subject}`);
if (others.length > 0) process.exit(1);
