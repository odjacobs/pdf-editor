import { useLayoutEffect, useState } from "react";
import {
  Circle,
  Highlighter,
  MessageSquare,
  Paperclip,
  Pencil,
  Pentagon,
  Reply,
  Slash,
  Square,
  Stamp,
  StickyNote,
  Strikethrough,
  TextCursorInput,
  Trash2,
  Type,
  Underline,
  Waypoints,
  SpellCheck,
  Eraser,
} from "lucide-react";
import { authorName, cssColor, formatDate, kindName, kindOf, plural, shortDate, timeOf } from "./summary";
import type { CommentInfo, Rgb } from "./types";

const ICONS: Record<string, typeof Type> = {
  Text: StickyNote,
  FreeText: Type,
  Highlight: Highlighter,
  Underline: Underline,
  Squiggly: SpellCheck,
  StrikeOut: Strikethrough,
  Caret: TextCursorInput,
  Ink: Pencil,
  Square: Square,
  Circle: Circle,
  Line: Slash,
  Polygon: Pentagon,
  PolyLine: Waypoints,
  Stamp: Stamp,
  FileAttachment: Paperclip,
  Redact: Eraser,
};

/** The box open on a card: writing a reply, or changing the comment's text or a reply's. */
export type Draft =
  | { kind: "reply" | "edit"; key: string; text: string }
  | { kind: "editReply"; key: string; replyId: number; text: string };

/** What a card is being asked to confirm: deleting the comment, or one of its replies. */
export interface Confirm {
  key: string;
  replyId: number | null;
}

/** What the card can ask of the panel. */
export interface CardActions {
  draft: (draft: Draft | null) => void;
  submit: () => void;
  confirm: (confirm: Confirm | null) => void;
  remove: (replyId: number | null) => void;
  toggle: (textKey: string) => void;
}

interface Props {
  itemKey: string;
  page: number;
  comment: CommentInfo;
  showPage: boolean;
  author: string;
  now: number;
  /** The card the keyboard is on: its buttons are the ones Tab reaches. */
  active: boolean;
  tabbable: boolean;
  selected: boolean;
  draft: Draft | null;
  confirm: Confirm | null;
  busy: boolean;
  /** Texts shown in full. */
  expanded: ReadonlySet<string>;
  actions: CardActions;
}

/** A dark or light icon, whichever shows on this colour. */
const inkOn = ([r, g, b]: Rgb) => (0.299 * r + 0.587 * g + 0.114 * b > 0.55 ? "#000" : "#fff");

/** Text cut off after a few lines, with a button to see the rest. */
function ClampedText({ text, open, tabIndex, onToggle }: { text: string; open: boolean; tabIndex: number; onToggle: () => void }) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    if (!element || open) return;
    const measure = () => setCut(element.scrollHeight > element.clientHeight + 1);
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    return () => resize.disconnect();
  }, [element, text, open]);

  return (
    <>
      <div ref={setElement} className={open ? "comments-text" : "comments-text comments-clamped"}>
        {text}
      </div>
      {(cut || open) && (
        <button type="button" className="comments-more" tabIndex={tabIndex} aria-expanded={open} onClick={onToggle}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </>
  );
}

function Editor({ draft, label, busy, actions }: { draft: Draft; label: string; busy: boolean; actions: CardActions }) {
  return (
    <div className="comments-editor">
      <textarea
        className="comments-input"
        aria-label={label}
        placeholder={label}
        rows={3}
        autoFocus
        // Start at the end of what is there.
        onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
        value={draft.text}
        readOnly={busy}
        onChange={(e) => actions.draft({ ...draft, text: e.target.value })}
        onKeyDown={(e) => {
          // Every key is the text's own; none of them moves about the list or the document.
          if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            actions.draft(null);
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            actions.submit();
          }
        }}
      />
      <div className="comments-editor-buttons">
        <button type="button" className="comments-button comments-primary" disabled={busy} onClick={actions.submit}>
          {draft.kind === "reply" ? "Reply" : "Save"}
        </button>
        <button type="button" className="comments-button" onClick={() => actions.draft(null)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ConfirmDelete({ question, busy, onDelete, onCancel }: { question: string; busy: boolean; onDelete: () => void; onCancel: () => void }) {
  return (
    <div
      className="comments-confirm"
      role="group"
      aria-label={question}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <span>{question}</span>
      <div className="comments-editor-buttons">
        <button type="button" className="comments-button comments-danger" disabled={busy} onClick={onDelete}>
          Delete
        </button>
        {/* The safe answer has the keyboard. */}
        <button type="button" className="comments-button" autoFocus onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function IconAction({ label, icon: Icon, tabIndex, onClick }: { label: string; icon: typeof Type; tabIndex: number; onClick: () => void }) {
  return (
    <button type="button" className="comments-action" aria-label={label} title={label} tabIndex={tabIndex} onClick={onClick}>
      <Icon size={14} aria-hidden="true" />
    </button>
  );
}

/** One comment with its replies, and whatever is being done to it. */
export function CommentCard(props: Props) {
  const { itemKey: key, page, comment, showPage, author, now, active, tabbable, selected, draft, confirm, busy, expanded, actions } = props;
  const Icon = ICONS[comment.type] ?? MessageSquare;
  const tab = active ? 0 : -1;
  const kind = kindName(kindOf(comment));

  const byline = (who: string, time: number | null) => (
    <>
      <span className={who && who === author ? "comments-author comments-mine" : "comments-author"}>
        {authorName(who)}
        {who && who === author ? " (you)" : ""}
      </span>
      {time !== null && (
        <span className="comments-date" title={formatDate(time)}>
          {shortDate(time, now)}
        </span>
      )}
    </>
  );

  return (
    <div
      className={selected ? "comments-card comments-selected" : "comments-card"}
      data-card={key}
      role="article"
      tabIndex={tabbable ? 0 : -1}
      aria-current={selected ? "true" : undefined}
      aria-label={`${kind} by ${authorName(comment.author)} on page ${page + 1}`}
    >
      <div className="comments-head">
        <span
          className="comments-icon"
          title={kind}
          style={comment.color ? { background: cssColor(comment.color), color: inkOn(comment.color) } : undefined}
        >
          <Icon size={13} aria-hidden="true" />
        </span>
        {byline(comment.author, timeOf(comment))}
      </div>
      {showPage && <div className="comments-page">Page {page + 1}</div>}

      {draft?.kind === "edit" ? (
        <Editor draft={draft} label="Comment text" busy={busy} actions={actions} />
      ) : (
        comment.contents && (
          <ClampedText text={comment.contents} open={expanded.has(key)} tabIndex={tab} onToggle={() => actions.toggle(key)} />
        )
      )}

      <div className="comments-actions">
        <IconAction label="Reply" icon={Reply} tabIndex={tab} onClick={() => actions.draft({ kind: "reply", key, text: "" })} />
        <IconAction label="Edit comment" icon={Pencil} tabIndex={tab} onClick={() => actions.draft({ kind: "edit", key, text: comment.contents })} />
        <IconAction label="Delete comment" icon={Trash2} tabIndex={tab} onClick={() => actions.confirm({ key, replyId: null })} />
      </div>
      {confirm && confirm.replyId === null && (
        <ConfirmDelete
          question={
            comment.replies.length
              ? `Delete this comment and its ${plural(comment.replies.length, "reply", "replies")}?`
              : "Delete this comment?"
          }
          busy={busy}
          onDelete={() => actions.remove(null)}
          onCancel={() => actions.confirm(null)}
        />
      )}

      {comment.replies.length > 0 && (
        <ul className="comments-replies">
          {comment.replies.map((reply) => (
            <li key={reply.id}>
              <div className="comments-head">{byline(reply.author, timeOf(reply))}</div>
              {draft?.kind === "editReply" && draft.replyId === reply.id ? (
                <Editor draft={draft} label="Reply text" busy={busy} actions={actions} />
              ) : (
                <ClampedText
                  text={reply.text}
                  open={expanded.has(`${key}:${reply.id}`)}
                  tabIndex={tab}
                  onToggle={() => actions.toggle(`${key}:${reply.id}`)}
                />
              )}
              <div className="comments-actions">
                <IconAction
                  label="Edit reply"
                  icon={Pencil}
                  tabIndex={tab}
                  onClick={() => actions.draft({ kind: "editReply", key, replyId: reply.id, text: reply.text })}
                />
                <IconAction label="Delete reply" icon={Trash2} tabIndex={tab} onClick={() => actions.confirm({ key, replyId: reply.id })} />
              </div>
              {confirm && confirm.replyId === reply.id && (
                <ConfirmDelete
                  question="Delete this reply?"
                  busy={busy}
                  onDelete={() => actions.remove(reply.id)}
                  onCancel={() => actions.confirm(null)}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {draft?.kind === "reply" && <Editor draft={draft} label="Write a reply" busy={busy} actions={actions} />}
    </div>
  );
}
