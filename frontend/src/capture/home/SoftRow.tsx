// One Recent / Library row in the Soft skin (TC-871): a kind tile, the title, a
// time-and-source line, then the length and a chevron. A capture issue swaps the
// tile for "!" and the state line for the issue's. A saved recording that is
// missing some audio keeps its row and adds a quiet line under it, which opens
// its details. Each row is labelled with all of it: the state is in the label,
// never in colour alone.
// T22 adds pipeline status to this row.
import { ChevronRightIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  formatClockDuration,
  formatSpokenDuration,
} from "../library/formatters";
import {
  issueIsFailure,
  issueIsInformational,
  issueMeta,
  type HomeIssue,
} from "./captureIssues";
import { RowBadge } from "../library/RowBadge";
import { HOME_COPY } from "./homeCopy";
import { pipelineTrackLabel, pipelineTranscriptStatus, PipelineTrackSummary } from "../pipeline/PipelineTrackSummary";
import type { NotePipeline } from "@/lib/voiceNotes/notePipeline";

export interface SoftRowProps {
  icon: LucideIcon;
  title: string;
  clampTitle?: boolean;
  /** "Today 2:18 AM" (or the source and time). */
  meta: string;
  /** Optional visual formatting of the same meta text. */
  metaContent?: ReactNode;
  /** A second quiet line under the meta; said in the label after it. */
  subMeta?: string;
  /** "On this phone" or "Saving…": a note not yet settled in the space; said in the label, shown before the meta. */
  badge?: string;
  durationSecs?: number | null;
  issue?: HomeIssue;
  /** A destination: the row is a link. */
  href?: string;
  /** Otherwise a button (an issue's sheet); neither makes a plain, labelled row. */
  onActivate?: (row: HTMLElement) => void;
  /** The informational line's button, for a partial-audio recording: opens its details. */
  onDetails?: (opener: HTMLElement) => void;
  selected?: boolean;
  testId: string;
  sourceId?: string;
  pipeline?: NotePipeline;
  activityStatus?: string | null;
  /** Beside the row, never inside its link: the rename pencil. */
  trailing?: ReactNode;
  /** The inline title editor; replaces the row while it is open. */
  editor?: ReactNode;
}

/** What sits under the title: the issue's line, except for an informational one, which has a line of its own below. */
function stateLine(issue: HomeIssue | undefined, meta: string): string {
  return issue && !issueIsInformational(issue) ? issueMeta(issue) : meta;
}

/** The row's one accessible name: the title, what it says under it, how long, and its state. */
export function softRowLabel(
  props: Pick<
    SoftRowProps,
    "title" | "meta" | "subMeta" | "badge" | "durationSecs" | "issue" | "onActivate" | "pipeline" | "activityStatus"
  >,
): string {
  const parts = [props.title];
  if (props.badge) parts.push(props.badge);
  if (props.activityStatus) parts.push(props.activityStatus);
  else if (props.pipeline && (!props.pipeline.done || pipelineTranscriptStatus(props.pipeline) !== null)) parts.push(pipelineTrackLabel(props.pipeline));
  parts.push(stateLine(props.issue, props.meta));
  if (props.subMeta) parts.push(props.subMeta);
  if (props.durationSecs != null)
    parts.push(formatSpokenDuration(props.durationSecs));
  if (props.issue && issueIsInformational(props.issue))
    parts.push(issueMeta(props.issue));
  if (props.issue && issueIsFailure(props.issue))
    parts.push(HOME_COPY.needsAttention);
  if (props.issue && props.onActivate) parts.push(HOME_COPY.opensDetails);
  return parts.join(". ");
}

function Spinner() {
  return (
    <span
      className="soft-spinner"
      aria-hidden="true"
      data-testid="soft-row-spinner"
    />
  );
}

export function SoftRow(props: SoftRowProps) {
  const { issue } = props;
  const failed = issue !== undefined && issueIsFailure(issue);
  const notice = issue !== undefined && issueIsInformational(issue) ? issueMeta(issue) : null;
  const Icon = props.icon;
  const label = softRowLabel(props);
  const chevron = !props.trailing && (props.href !== undefined || props.onActivate !== undefined);
  const body = (
    <>
      <span
        className="soft-tile"
        aria-hidden="true"
        data-failed={failed ? "true" : undefined}
      >
        {failed ? (
          <span className="soft-tile-bang">!</span>
        ) : (
          <Icon className="soft-ico" />
        )}
      </span>
      <span className="soft-row-text">
        <b className={props.clampTitle ? "soft-row-title line-clamp-2" : "soft-row-title"}>{props.title}</b>
        <span
          className="soft-row-meta"
          data-testid="soft-row-meta"
          data-failed={failed ? "true" : undefined}
        >
          {issue?.kind === "finalization_timed_out" && !props.pipeline && <Spinner />}
          {props.badge && <RowBadge>{props.badge}</RowBadge>}
          {issue && !issueIsInformational(issue) ? issueMeta(issue) : props.metaContent ?? props.meta}
        </span>
        {props.subMeta && <span className="soft-row-meta" data-testid="soft-row-submeta">{props.subMeta}</span>}
        {props.activityStatus && <span className={props.activityStatus.startsWith("Needs attention") ? "soft-row-meta text-amber-700 dark:text-amber-300" : "soft-row-meta"} data-testid="library-note-status">{props.activityStatus}</span>}
        {!props.activityStatus && props.pipeline && (!props.pipeline.done || pipelineTranscriptStatus(props.pipeline) !== null) && <PipelineTrackSummary pipeline={props.pipeline} />}
      </span>
      {(props.durationSecs != null || chevron) && (
        <span className="soft-row-aside" aria-hidden="true">
          {props.durationSecs != null && (
            <span className="tnum">
              {formatClockDuration(props.durationSecs)}
            </span>
          )}
          {chevron && <ChevronRightIcon className="soft-chev" />}
        </span>
      )}
    </>
  );
  const common = {
    className: "soft-row",
    "aria-label": label,
    "data-selected": props.selected ? "true" : undefined,
  };
  if (props.editor) {
    return <li className="soft-row-item" data-testid={props.testId} data-source-id={props.sourceId}>{props.editor}</li>;
  }
  return (
    <li
      className="soft-row-item"
      data-renamable={props.trailing ? "true" : undefined}
      data-testid={props.testId}
      data-source-id={props.sourceId}
      data-issue={issue?.kind}
      data-notice={notice !== null ? "true" : undefined}
    >
      {props.href !== undefined ? (
        <Link
          to={props.href}
          {...common}
          aria-current={props.selected ? "page" : undefined}
        >
          {body}
        </Link>
      ) : props.onActivate ? (
        <button
          type="button"
          onClick={(event) => props.onActivate?.(event.currentTarget)}
          {...common}
        >
          {body}
        </button>
      ) : (
        <div role="group" {...common}>
          {body}
        </div>
      )}
      {props.trailing}
      {notice !== null && props.onDetails && (
        <button
          type="button"
          className="soft-row-notice"
          aria-label={`${notice}. ${HOME_COPY.opensDetails}`}
          onClick={(event) => props.onDetails?.(event.currentTarget)}
          data-testid="soft-row-notice"
        >
          {notice}
        </button>
      )}
    </li>
  );
}
