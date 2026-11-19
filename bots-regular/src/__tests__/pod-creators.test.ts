import { describe, expect, test } from "bun:test";
import { ALLOWED_POD_CREATORS, podCreators } from "../pod-creators";

const role = (kind: "Role" | "ClusterRole", name: string, namespace: string | undefined, rules: unknown[]) =>
  ({ kind, metadata: { name, namespace }, rules });
const binding = (kind: "RoleBinding" | "ClusterRoleBinding", namespace: string | undefined, roleKind: string, roleName: string, subjects: unknown[]) =>
  ({ kind, metadata: { name: `${roleName}-binding`, namespace }, roleRef: { kind: roleKind, name: roleName }, subjects });
const POD_CREATE = { apiGroups: [""], resources: ["pods", "pods/exec"], verbs: ["create", "get", "delete"] };

describe("who may create pods in the sandbox namespace", () => {
  test("lists every account a Role or ClusterRole lets create pods there, and nobody else", () => {
    const items = [
      role("Role", "sandbox-controller", "sandboxes", [POD_CREATE]),
      binding("RoleBinding", "sandboxes", "Role", "sandbox-controller", [
        { kind: "User", name: "person@example.com" },
        { kind: "ServiceAccount", namespace: "sandbox-system", name: "sandbox-sweeper" },
      ]),
      binding("RoleBinding", "sandboxes", "Role", "sandbox-controller", [{ kind: "ServiceAccount", namespace: "bots-regular", name: "bots-regular" }]),
      role("Role", "bots-regular-sandbox-policy", "sandboxes", [{ apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["create"] }]),
      binding("RoleBinding", "sandboxes", "Role", "bots-regular-sandbox-policy", [{ kind: "User", name: "policy-only@example.com" }]),
      role("Role", "reader", "sandboxes", [{ apiGroups: [""], resources: ["pods"], verbs: ["get", "list"] }]),
      binding("RoleBinding", "sandboxes", "Role", "reader", [{ kind: "User", name: "reader@example.com" }]),
      role("Role", "elsewhere", "other", [POD_CREATE]),
      binding("RoleBinding", "other", "Role", "elsewhere", [{ kind: "User", name: "other-namespace@example.com" }]),
      role("ClusterRole", "edit", undefined, [{ apiGroups: ["", "apps"], resources: ["*"], verbs: ["*"] }]),
      binding("ClusterRoleBinding", undefined, "ClusterRole", "edit", [{ kind: "Group", name: "developers@example.com" }]),
      binding("RoleBinding", "sandboxes", "ClusterRole", "edit", [{ kind: "User", name: "namespace-editor@example.com" }]),
      binding("ClusterRoleBinding", undefined, "ClusterRole", "edit", [
        { kind: "Group", name: "system:masters" },
        { kind: "ServiceAccount", namespace: "kube-system", name: "replicaset-controller" },
      ]),
    ];
    const subjects = podCreators(items, "sandboxes");
    expect(subjects).toEqual([
      "Group developers@example.com",
      "ServiceAccount bots-regular/bots-regular",
      "ServiceAccount sandbox-system/sandbox-sweeper",
      "User namespace-editor@example.com",
      "User person@example.com",
    ]);
    expect(subjects.filter(subject => !ALLOWED_POD_CREATORS.includes(subject))).toEqual([
      "Group developers@example.com",
      "User namespace-editor@example.com",
      "User person@example.com",
    ]);
  });
});
