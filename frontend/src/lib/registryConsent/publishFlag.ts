// Kill switch for the finish-setup registry publish (TC-3547): the Home card, the `?finish-setup=registry` link, the
// SDK's `account.setup.pending` notice and every call to the SDK's `ensureOwnerRegistryRecord()`.
//
// OFF by default. Incident 2026-11-30: the web-sdk this app depends on publishes an owner's FIRST registry location record
// listing only the session's space (`applications`) and no encryption node. For an existing account that record makes
// every other space (account, default, secrets, public, agents) unroutable (NODE_NOT_FOUND everywhere); it broke a real
// account. Turn this back on (VITE_FINISH_SETUP_REGISTRY_PUBLISH=true) only once TinyChat depends on a web-sdk whose
// `ensureOwnerRegistryRecord()` publishes all of the account's spaces and its encryption node.
//
// TC-4594: production web leaves it unset again. OpenKey now publishes the owner's Location Registry record itself
// (TC-4593), so One no longer asks. The repair card for an incomplete record does not depend on this switch.

/**
 * On only when VITE_FINISH_SETUP_REGISTRY_PUBLISH is exactly "true". Off: no card, a finish-setup link is removed from
 * the address and does nothing, the SDK's setup signal opens no notice, and the SDK is never asked to publish. Read at
 * call time, so a test can set `import.meta.env` around the flow it checks.
 */
export function finishSetupRegistryPublishEnabled(): boolean {
  return import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH === "true";
}
