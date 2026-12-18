import { Component, type RefObject } from "react";
import type { PrivateFeedLayout } from "./PrivateFeedPosts";
import { topInScroller } from "./focusRow";
import { STREAM_COVER_PX } from "./feedStream";

type Published = PrivateFeedLayout["published"];
type PostRow = { kind: "personal"; slot: Published[number] };

/**
 * Only at render time, after connected grouping, filtering and ranking. For Recent
 * and For you, insert before the first older row without reordering connected cards.
 * Posts have no priority, deadline or expiry, so follow ranked items for those sorts.
 */
export function mixedUpdates<T>(rows: readonly T[], published: Published, byTime: boolean, newest: (row: T) => number): readonly (T | PostRow)[] {
  if (!published.length) return rows;
  const posts = [...published].sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id));
  const result: (T | PostRow)[] = [];
  let index = 0;
  function through(time: number) {
    while (index < posts.length && posts[index]!.publishedAt >= time) result.push({ kind: "personal", slot: posts[index++]! });
  }
  for (const row of rows) {
    if (byTime) through(newest(row));
    result.push(row);
  }
  through(-Infinity);
  return result;
}

export const STREAM_ROWS = "li[data-card-key], li[data-personal-update]";

interface AnchorProps {
  root: RefObject<HTMLElement | null>;
  personal: string;
  snapshotAnchor: RefObject<unknown>;
  mode: string;
}
interface Anchor { row: HTMLElement; top: number }

/**
 * A private refresh does not commit a HomeFeedSnapshot. Measure before React changes
 * the list so a new post above the reading line
 * doesn't move the reader. Never hold a stale private slot on screen.
 */
export class PersonalStreamAnchor extends Component<AnchorProps, object, Anchor | null> {
  getSnapshotBeforeUpdate(previous: AnchorProps): Anchor | null {
    const { personal, mode, snapshotAnchor } = this.props;
    // Home already measured a connected update in this commit. Its lineage
    // anchor covers both kinds of row, so never compensate the same change twice.
    if (snapshotAnchor.current || previous.mode !== mode || previous.personal === personal) return null;
    const root = this.props.root.current;
    if (!root || root.scrollTop <= 0 || !root.clientHeight) return null;
    const focused = root.ownerDocument.activeElement?.closest<HTMLElement>(STREAM_ROWS);
    const line = root.scrollTop + STREAM_COVER_PX;
    let first: Anchor | null = null;
    for (const row of root.querySelectorAll<HTMLElement>(STREAM_ROWS)) {
      if (!row.offsetHeight || row.closest("[hidden]")) continue;
      const top = topInScroller(row, root);
      if (top + row.offsetHeight <= line || top >= root.scrollTop + root.clientHeight) continue;
      if (row === focused) return { row, top };
      first ??= { row, top };
      if (!focused) break;
    }
    return first;
  }

  componentDidUpdate(_prev: AnchorProps, _state: object, anchor?: Anchor | null) {
    const root = this.props.root.current;
    if (!root || !anchor || !root.contains(anchor.row)) return;
    const delta = topInScroller(anchor.row, root) - anchor.top;
    if (delta) root.scrollTop = Math.max(0, root.scrollTop + delta);
  }

  render() { return null; }
}
