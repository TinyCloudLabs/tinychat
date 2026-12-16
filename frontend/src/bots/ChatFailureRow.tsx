import { Button } from "@/components/ui/button";
import { BOTS_STRINGS } from "./botsStrings";
import { clearHistoryDecline } from "./historyAuthorization";

export function ChatFailureRow({ text, onRetry, declined, onReconnect, signedOut }: {
  text: string;
  onRetry?: () => void;
  declined?: boolean;
  onReconnect?: () => void;
  signedOut?: boolean;
}) {
  const action = signedOut ? onReconnect : onRetry;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-callout text-muted-foreground">
      <p>{text}</p>
      {action && (
        <Button type="button" variant="outline" size="sm" onClick={() => {
          if (declined) clearHistoryDecline();
          action();
        }}>
          {signedOut ? BOTS_STRINGS.signIn : declined ? BOTS_STRINGS.reviewRequest : BOTS_STRINGS.tryAgain}
        </Button>
      )}
    </div>
  );
}
