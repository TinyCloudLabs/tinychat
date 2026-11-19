// Who may create pods in the sandbox namespace through Kubernetes RBAC, from `kubectl get -o json` output of the
// namespace's Roles and RoleBindings and the cluster's ClusterRoles and ClusterRoleBindings. The deploy workflow runs
// it (scripts/pod-creators.ts) and fails when anyone beyond ALLOWED_POD_CREATORS may.

/** This service's account, and the library's sweeper, which is bound to the same Role by the library's manifests. */
export const ALLOWED_POD_CREATORS = ["ServiceAccount bots-regular/bots-regular", "ServiceAccount sandbox-system/sandbox-sweeper"];

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? { ...value } : {};

/**
 * Every subject that a Role in `namespace` or a ClusterRole lets create pods there, as "<kind> [<namespace>/]<name>",
 * leaving out Kubernetes' own (names starting "system:" and service accounts in kube-system).
 */
export function podCreators(items: unknown[], namespace: string): string[] {
  const creating = new Set<string>();
  for (const item of items.map(record)) {
    const meta = record(item.metadata);
    if (item.kind !== "Role" && item.kind !== "ClusterRole") continue;
    if (item.kind === "Role" && meta.namespace !== namespace) continue;
    const creates = (Array.isArray(item.rules) ? item.rules : []).map(record).some(rule =>
      strings(rule.apiGroups).some(group => group === "" || group === "*") &&
      strings(rule.resources).some(resource => resource === "pods" || resource === "*") &&
      strings(rule.verbs).some(verb => verb === "create" || verb === "*"));
    if (creates) creating.add(`${item.kind} ${meta.name}`);
  }
  const subjects = new Set<string>();
  for (const item of items.map(record)) {
    const meta = record(item.metadata);
    if (item.kind !== "ClusterRoleBinding" && !(item.kind === "RoleBinding" && meta.namespace === namespace)) continue;
    const role = record(item.roleRef);
    if (!creating.has(`${role.kind} ${role.name}`)) continue;
    for (const subject of (Array.isArray(item.subjects) ? item.subjects : []).map(record)) {
      const name = String(subject.name);
      if (name.startsWith("system:") || (subject.kind === "ServiceAccount" && subject.namespace === "kube-system")) continue;
      subjects.add(subject.kind === "ServiceAccount" ? `ServiceAccount ${subject.namespace}/${name}` : `${subject.kind} ${name}`);
    }
  }
  return [...subjects].sort();
}
