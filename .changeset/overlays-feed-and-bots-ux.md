---
"@tinychat/frontend": patch
---

Improve feed keyboard shortcuts, overlays, card layouts, and bot/chat UX:

- Guard global feed shortcuts when the feed is inert or hidden, when a modal, alert dialog, or recorder sheet is open above it, or when focus is inside an editable field; keep `j`/`k` navigation clear of the sticky feed header and hide stream filter/sort controls while viewing an agent profile.
- Keep the desktop card header and `Next decision` footer pinned while long cards scroll internally, and yield the card's `Tab` focus trap when a nested sheet or dialog opens above it.
- Deduplicate redundant `Reference` vs `Card ID` labels in card details, add desktop `1`–`4` key hints and `aria-keyshortcuts` on answer options without altering button text, enlarge coarse-pointer touch targets on pending send pills, cap filter popover height with readable type labels, and prevent card action buttons from overflowing narrow viewports.
- Prevent Vaul drag-dismiss conflicts inside link sheets (`data-vaul-no-drag`) and show a slow-frame hint after 8 seconds, use `--tc-app-height` and safe-area bottom spacing on post pages, and update standing-reads product copy to TinyCloud One.
- Forward `className`, `onCloseAutoFocus`, and `bare` across both branches of `ResponsiveSheet`, keep mobile `AlertDialogContent` inset and scrollable, clear the phone `PillTabBar` in `BotView` and make the mobile bot panel sheet scrollable, open chat markdown links safely in-app or in a new tab while wrapping wide tables in horizontal scroll containers, preserve scroll position when loading older `MainChat` messages, only auto-scroll streaming replies when near the bottom, keep `HomeAskBox` drafts synced with `MainChat` and `BotView`, and keep thread actions keyboard-visible.
