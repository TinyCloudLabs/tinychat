import {
  NATIVE_OAUTH_TIMERS,
  capacitorNativeOAuthPorts,
  startNativeOAuth,
  type NativeOAuthReturn,
} from "../connectors/googleOAuthNative";

const CALLBACK = "xyz.tinycloud.exo://oauth/voiceprints?";

function parseVoiceprintReturn(url: string, expectedState: string): NativeOAuthReturn | null {
  // Older Android WebViews parse private-use schemes without a host. Match the
  // entire destination literally, before decoding any of the query string.
  if (!url.startsWith(CALLBACK) || url.includes("#")) return null;
  const query = new URLSearchParams(url.slice(CALLBACK.length));
  const states = query.getAll("state");
  if (states.length !== 1 || states[0] !== expectedState) return null;
  const issuers = query.getAll("iss");
  if (issuers.length > 1 || (issuers.length && issuers[0] !== "https://api.openkey.so/api/auth")) return null;
  if (query.has("error")) return { kind: "not-completed" };
  const codes = query.getAll("code");
  return codes.length === 1 && codes[0].trim() ? { kind: "code", code: codes[0] } : null;
}

/** Only the initiating WebView holds the PKCE verifier. Never replay a launch URL. */
export async function authorizeVoiceprintMobile(
  url: string,
  state: string,
  ports = capacitorNativeOAuthPorts(),
  timers = NATIVE_OAUTH_TIMERS,
): Promise<string> {
  if (!ports) throw new Error("OpenKey requires the mobile app's system browser.");
  // The app supports ES2022 WebViews without Promise.withResolvers.
  return new Promise<string>((resolve, reject) => {
    const timeout = timers.set(() => {
      attempt.cancel();
      reject(new Error("OpenKey connection timed out. Please try again."));
    }, 180_000);
    const attempt = startNativeOAuth({
      ports,
      timers,
      url,
      expectedState: state,
      parseReturn: parseVoiceprintReturn,
      onOutcome(outcome) {
        timers.clear(timeout);
        if (outcome.kind === "code") resolve(outcome.code);
        else if (outcome.kind === "cancelled") reject(new Error("OpenKey authorization was not approved."));
        else reject(new Error("Could not open the system browser for OpenKey."));
      },
    });
  });
}
