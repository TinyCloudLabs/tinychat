import { useEffect } from "react";
import { useNavigate } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { ACCOUNT_SETUP_URL } from "@/lib/accountSetup";

import { OPENKEY_CALLBACK_PATH, openkeyCallbackStrings as copy } from "./strings";

/**
 * Where the OpenKey sign-in of the phone app returns. The phone's operating system hands this address to the app; a
 * browser that gets it instead (the app is not installed, or the link was opened on a computer) lands here.
 *
 * The address carries the sign-in's code and state. This page never reads them: it shows fixed words, and on mount it
 * replaces the address with the bare path so they leave the address bar and history. Nothing here sends or logs them.
 */
export function OpenKeyCallbackPage() {
  const navigate = useNavigate();
  useEffect(() => {
    navigate(OPENKEY_CALLBACK_PATH, { replace: true });
  }, [navigate]);

  return (
    <div className="flex h-full overflow-y-auto p-6">
      <main className="m-auto flex w-full min-w-0 max-w-sm flex-col items-center gap-5 text-center">
        <img src="/icons/pwa-192.png" alt="" className="size-12 rounded-2xl" />
        <div className="flex flex-col gap-1.5">
          <h1 className="font-display text-title-2">{copy.heading}</h1>
          <p className="text-callout text-muted-foreground">{copy.body}</p>
        </div>
        <Button asChild className="h-11 px-6 fine:h-9 fine:px-4">
          <a href={ACCOUNT_SETUP_URL} rel="noreferrer">{copy.button}</a>
        </Button>
      </main>
    </div>
  );
}
