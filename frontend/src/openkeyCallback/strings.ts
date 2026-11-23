/** Where the phone app's OpenKey sign-in comes back to (an app link). A browser that lands here gets the page below. */
export const OPENKEY_CALLBACK_PATH = "/openkey/callback";

export const openkeyCallbackStrings = {
  heading: "Finish signing in on the app",
  body: "This page finishes signing in to the TinyCloud One phone app, so it can't sign you in here. Open TinyCloud One on your phone and sign in from there.",
  button: "Go to tinycloud.one",
} as const;
