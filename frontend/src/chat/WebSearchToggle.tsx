import { GlobeIcon } from "lucide-react";

import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import { cn } from "@/lib/utils";
import { useWebSearch } from "./webSearchSetting";

export const WEB_SEARCH_STRINGS = {
  on: "Web search is on. The model can send search queries to Tavily, outside the private enclave.",
  off: "Web search is off. Turn it on to let the model send search queries to Tavily, outside the private enclave.",
} as const;

/** Web search on or off for chat, in the composer's toolbar. */
export function WebSearchToggle({ account }: { account: string | null }) {
  const [on, setOn] = useWebSearch(account);
  return (
    <TooltipIconButton
      type="button"
      tooltip={on ? WEB_SEARCH_STRINGS.on : WEB_SEARCH_STRINGS.off}
      side="top"
      aria-label="Web search"
      aria-pressed={on}
      disabled={!account}
      onClick={() => setOn(!on)}
      className={cn("size-11 shrink-0 rounded-full fine:size-8", on && "bg-selected text-primary hover:bg-selected hover:text-primary")}
    >
      <GlobeIcon className="size-4" />
    </TooltipIconButton>
  );
}
