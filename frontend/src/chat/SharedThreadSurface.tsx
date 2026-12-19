import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { APP_NAME } from "@/lib/homeSite";
import { loadSharedThreadFromToken } from "@/lib/tinychatShareLinks";
import type { StoredMessageItem, ThreadDoc } from "@/lib/threadStore";

function sharedMessageKey(item: StoredMessageItem, index: number): string {
  const id = (item.message as { id?: unknown })?.id;
  return typeof id === "string" ? id : String(index);
}

function messageText(item: StoredMessageItem): string {
  const parts = (item.message?.content ?? []) as readonly unknown[];
  return parts
    .map((part) => {
      const p = part as { type?: string; text?: unknown };
      return p.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .join("");
}

function SharedMessage({ item }: { item: StoredMessageItem }) {
  const role = item.message?.role;
  const text = messageText(item);
  if (!text) return null;

  if (role === "user") {
    return (
      <div className="flex w-full justify-end">
        <div className="max-w-[80%] overflow-hidden whitespace-pre-wrap break-words rounded-3xl bg-muted px-5 py-2.5 text-sm leading-relaxed text-foreground">
          {text}
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-1">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground">
          T
        </span>
        <span>TinyCloud One</span>
      </div>
      <div className="whitespace-pre-wrap break-words pl-7 text-sm leading-relaxed text-foreground">
        {text}
      </div>
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error";
}

export function SharedThreadSurface(props: { token: string; onClose: () => void }) {
  const [thread, setThread] = useState<ThreadDoc | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setThread(null);
    setError(null);
    loadSharedThreadFromToken(props.token)
      .then((doc) => {
        if (!cancelled) setThread(doc);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [props.token]);

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-muted-foreground">Shared chat</div>
          <h1 className="truncate text-sm font-semibold text-foreground">
            {thread?.title ?? APP_NAME}
          </h1>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
          Close
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4">
        <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-6 py-8">
          {!thread && !error && (
            <div className="text-sm text-muted-foreground">Loading shared chat...</div>
          )}
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          )}
          {thread?.messages.map((item, index) => (
            <SharedMessage key={sharedMessageKey(item, index)} item={item} />
          ))}
        </div>
      </div>
    </div>
  );
}
