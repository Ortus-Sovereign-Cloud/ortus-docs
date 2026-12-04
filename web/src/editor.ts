// The editor (board DocEditor): the page shared live with everyone in
// it (their cursors, their changes, who is editing and who is viewing),
// editing or suggesting, comments on a passage, the suggestions to
// accept or reject, named versions, sending for approval.
import { ApiError, LitElement, LocalizeController, call, controls, css, customElement, html, nothing, property, query, state } from "ortus-kit";
import { baseKeymap, setBlockType, toggleMark } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { addRowAfter, columnResizing, goToNextCell, tableEditing } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { redo, undo, yCursorPlugin, ySyncPlugin, yUndoPlugin } from "y-prosemirror";
import { t } from "./i18n.js";
import type { DocsKey } from "./locales/en.js";
import { schema } from "./schema.js";
import { asSuggestion, remote, settle, suggestions, type Suggestion } from "./suggest.js";
import { Sync, type Here, type Opened } from "./sync.js";
import { downloadDocx, printPdf } from "./word.js";

interface Comment {
  id: string;
  thread: string;
  author: string;
  body: string;
  quote: string;
  assignedTo: string | null;
  resolved: boolean;
  at: number;
}

/** A named version: the document as it was when someone named it. */
interface Version {
  n: number;
  name: string | null;
  by: string | null;
  at: number;
}

type Mode = "editing" | "suggesting" | "viewing";
type Command = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean;

// y-prosemirror asks the editor's root for a range; the editor lives in a
// shadow root, which has none of its own: the document's serves.
const shadowProto = ShadowRoot.prototype as unknown as { createRange?: () => Range };
if (!shadowProto.createRange) shadowProto.createRange = () => document.createRange();

const TONES = ["#a5b4ff", "#f9b77a", "#6ee0d0", "#d4f27a", "#ffa39a", "#eceef3"];

function tone(text: string): string {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TONES[h % TONES.length]!;
}

function initials(name: string): string {
  const w = name.split(/[\s@.]+/).filter(Boolean);
  return ((w[0]?.[0] ?? "?") + (w.length > 1 ? (w[1]?.[0] ?? "") : "")).toUpperCase();
}

function ago(ms: number, lang: string): string {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  return new Intl.RelativeTimeFormat(lang, { numeric: "auto" }).format(-Math.max(0, minutes), "minute");
}

/** When a comment was written: the time today, "yesterday", else the day. */
function when(ms: number, lang: string): string {
  const today = new Date(Date.now());
  today.setHours(0, 0, 0, 0);
  if (ms >= today.getTime()) return new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
  if (ms >= today.getTime() - 86_400_000) {
    const text = new Intl.RelativeTimeFormat(lang, { numeric: "auto" }).format(-1, "day");
    return text.charAt(0).toLocaleUpperCase(lang) + text.slice(1);
  }
  return new Intl.DateTimeFormat(lang, { day: "numeric", month: "short" }).format(ms);
}

/** When a version was named: the day and the time (24 hours). */
function stamp(ms: number, lang: string): string {
  return new Intl.DateTimeFormat(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
}

const RANK: Record<string, number> = { editing: 3, suggesting: 2, viewing: 1 };

/** Keys in an open menu: the arrows move, Escape closes it back to its
 *  button, Tab leaves it. */
function menuKeys(event: KeyboardEvent, close: () => void): void {
  const menu = event.currentTarget as HTMLElement;
  const items = [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])')];
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    close();
    menu.parentElement?.querySelector<HTMLElement>("button[aria-haspopup]")?.focus();
    return;
  }
  if (event.key === "Tab") {
    close();
    return;
  }
  const at = items.indexOf(event.composedPath()[0] as HTMLElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
  if (to === undefined || !items.length) return;
  event.preventDefault();
  items[(to + items.length) % items.length]?.focus();
}

@customElement("ortus-docs-editor")
export class OrtusDocsEditor extends LitElement {
  static override styles = [
    controls,
    css`
      :host {
        display: grid;
        grid-template-rows: auto auto 1fr;
        min-block-size: var(--ortus-screen, 100vh);
        color: var(--ortus-text);
        font-family: var(--ortus-font);
      }
      :host([embedded]) {
        min-block-size: 0;
        block-size: 100%;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
        margin-block: 14px 0;
        margin-inline: 20px;
        padding-block: 10px;
        padding-inline: 14px;
        border-radius: 16px;
        border: 1px solid var(--ortus-glass-line);
        background: var(--ortus-glass);
        box-shadow: var(--ortus-glass-shadow);
      }
      .crumb {
        display: inline-flex;
        align-items: center;
        min-block-size: 24px;
        gap: 4px;
        color: var(--ortus-text-3);
        font-size: 13px;
        text-decoration: none;
        border-radius: 6px;
      }
      .crumb:hover {
        color: var(--ortus-text);
      }
      .name {
        field-sizing: content;
        min-inline-size: 8ch;
        max-inline-size: min(420px, 100%);
        inline-size: auto;
        block-size: 32px;
        padding-inline: 4px;
        border: 1px solid transparent;
        border-radius: 8px;
        background: transparent;
        color: var(--ortus-text);
        font: inherit;
        font-size: 15px;
        font-weight: 600;
      }
      .name:hover:not([readonly]) {
        border-color: var(--ortus-line-strong);
      }
      .pill {
        padding-block: 2px;
        padding-inline: 8px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 500;
        color: var(--ortus-lime);
        background: color-mix(in srgb, var(--ortus-lime) 10%, transparent);
        white-space: nowrap;
      }
      .pill.saving {
        color: var(--ortus-text-3);
        background: var(--ortus-current);
      }
      .pill.trouble {
        color: var(--ortus-red);
        background: color-mix(in srgb, var(--ortus-red) 12%, transparent);
      }
      .chip {
        padding-block: 2px;
        padding-inline: 8px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 600;
        background: var(--ortus-current);
        color: var(--ortus-text-2);
      }
      .chip.label {
        font-family: var(--ortus-mono, monospace);
        background: color-mix(in srgb, var(--ortus-orange) 18%, transparent);
        color: var(--ortus-orange);
      }
      .people {
        display: flex;
        margin-inline-start: auto;
        padding-inline-start: 6px;
      }
      .people span {
        display: grid;
        place-items: center;
        inline-size: 30px;
        block-size: 30px;
        box-sizing: border-box;
        border-radius: 50%;
        margin-inline-start: -6px;
        border: 2px solid var(--ortus-bg);
        color: #0a0b10;
        font-size: 11px;
        font-weight: 700;
      }
      .people span.editing {
        border-color: var(--ortus-lime);
      }
      .people span.suggesting {
        border-color: var(--ortus-orange);
      }
      select.mode {
        block-size: 40px;
        padding-inline: 12px 32px;
        border-radius: 10px;
        border: 1px solid var(--ortus-line-input);
        background-color: transparent;
        color: var(--ortus-text);
        font: inherit;
        font-size: 13px;
        font-weight: 500;
      }
      select.mode:focus-visible {
        outline: 2px solid var(--ortus-accent);
        outline-offset: 2px;
      }
      header .button {
        block-size: 40px;
        padding-inline: 12px;
        font-size: 13px;
        font-weight: 500;
      }
      header .button.quiet {
        border-color: var(--ortus-line-input);
      }
      header .button.quiet[aria-expanded="true"] {
        background: var(--ortus-current);
      }
      header .button.primary {
        padding-inline: 14px;
        font-weight: 600;
      }
      .tools {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        align-items: center;
        margin-block: 10px 0;
        margin-inline: 20px;
        padding: 6px;
        border-radius: 12px;
        border: 1px solid var(--ortus-line);
        background: var(--ortus-surface);
      }
      .tools button,
      .tools select {
        block-size: 36px;
        min-inline-size: 36px;
        padding-inline: 10px;
        border: 0;
        border-radius: 8px;
        background-color: transparent;
        color: var(--ortus-text);
        font: inherit;
        font-size: 13px;
        cursor: pointer;
      }
      .tools select {
        background-color: var(--ortus-current);
        padding-inline: 8px 30px;
      }
      .tools button:disabled {
        color: var(--ortus-text-4);
        cursor: default;
      }
      .tools button:hover {
        background: var(--ortus-hover);
      }
      .tools button[aria-pressed="true"],
      .tools button[aria-expanded="true"] {
        background: var(--ortus-accent-soft);
        color: var(--ortus-accent-text, var(--ortus-text));
      }
      .tools button:focus-visible,
      .tools select:focus-visible,
      [role^="menuitem"]:focus-visible,
      .fold:focus-visible,
      .crumb:focus-visible,
      .name:focus-visible,
      .version-text:focus-visible {
        outline: 2px solid var(--ortus-accent);
        outline-offset: 2px;
      }
      .tools .bold {
        font-weight: 700;
        font-size: 14px;
      }
      .tools .italic {
        font-style: italic;
        font-size: 14px;
      }
      .tools .icon {
        font-size: 16px;
        line-height: 1;
      }
      .spacer {
        flex: 1;
      }
      .more {
        position: relative;
      }
      [role="menu"] {
        position: absolute;
        inset-block-start: calc(100% + 6px);
        inset-inline-end: 0;
        z-index: 6;
        display: grid;
        min-inline-size: 220px;
        padding: 6px;
        border-radius: 12px;
        border: 1px solid var(--ortus-glass-line);
        background: var(--ortus-glass-strong, var(--ortus-surface));
        box-shadow: var(--ortus-glass-shadow);
        backdrop-filter: blur(16px);
      }
      [role="menu"] hr {
        inline-size: 100%;
        margin-block: 4px;
        border: 0;
        border-block-start: 1px solid var(--ortus-line-strong);
      }
      .tools [role^="menuitem"] {
        display: flex;
        align-items: center;
        gap: 10px;
        block-size: auto;
        min-block-size: 40px;
        padding-inline: 12px;
        font-size: 14px;
        text-align: start;
        white-space: nowrap;
      }
      .tools [role^="menuitem"]:disabled {
        color: var(--ortus-text-3);
        cursor: default;
      }
      .tick {
        inline-size: 14px;
        color: var(--ortus-lime);
      }
      .body {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 320px;
        gap: 20px;
        padding: 20px;
        align-items: start;
      }
      .page {
        inline-size: 100%;
        max-inline-size: 760px;
        min-block-size: 70vh;
        margin-inline: auto;
        box-sizing: border-box;
        padding-block: 40px;
        padding-inline: 48px;
        border-radius: 16px;
        border: 1px solid var(--ortus-line);
        background: var(--ortus-surface);
        color: #dfe2ea;
        font-size: 15px;
        line-height: 1.65;
      }
      .ProseMirror {
        outline: none;
        white-space: pre-wrap;
        word-wrap: break-word;
        position: relative;
      }
      .ProseMirror h1 {
        margin-block: 0 12px;
        font-size: 28px;
        font-weight: 600;
        line-height: 1.25;
        color: var(--ortus-text);
      }
      .ProseMirror h2 {
        margin-block: 20px 8px;
        font-size: 19px;
        font-weight: 600;
        color: var(--ortus-text);
      }
      .ProseMirror p {
        margin-block: 0 14px;
      }
      .ProseMirror ul,
      .ProseMirror ol {
        margin-block: 0 14px;
        padding-inline-start: 24px;
      }
      .ProseMirror li p {
        margin-block: 0 4px;
      }
      .ProseMirror table {
        border-collapse: collapse;
        inline-size: 100%;
        font-size: 14px;
        margin-block: 12px;
      }
      .ProseMirror td,
      .ProseMirror th {
        border-block-end: 1px solid var(--ortus-line);
        padding: 8px;
        vertical-align: top;
        text-align: start;
      }
      .ProseMirror th {
        border-block-end-color: var(--ortus-line-strong);
        color: var(--ortus-text-3);
        font-weight: 600;
      }
      .ProseMirror td p,
      .ProseMirror th p {
        margin: 0;
      }
      .ProseMirror .selectedCell {
        background: var(--ortus-accent-soft);
      }
      ins.suggest-in {
        color: var(--ortus-teal);
        text-decoration: underline;
      }
      del.suggest-out {
        color: var(--ortus-red);
      }
      mark.comment {
        background: color-mix(in srgb, var(--ortus-orange) 25%, transparent);
        border-block-end: 2px solid var(--ortus-orange);
        color: inherit;
      }
      .ProseMirror-yjs-cursor {
        position: relative;
        border-inline-start: 2px solid;
        margin-inline: -1px;
      }
      .ProseMirror-yjs-selection {
        background: rgb(165 180 255 / 0.35);
      }
      .ProseMirror-yjs-cursor > div {
        position: absolute;
        inset-block-end: 100%;
        inset-inline-start: -1px;
        padding-block: 0;
        padding-inline: 6px;
        border-radius: 4px;
        font-family: var(--ortus-font);
        font-size: 12px;
        font-weight: 600;
        color: #0a0b10;
        white-space: nowrap;
      }
      aside {
        display: flex;
        flex-direction: column;
        gap: 12px;
        min-inline-size: 0;
      }
      .card {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 14px;
        border-radius: 14px;
        border: 1px solid var(--ortus-line);
        background: var(--ortus-surface);
        font-size: 14px;
      }
      .card.active {
        border-color: var(--ortus-orange);
      }
      .card p {
        margin: 0;
        line-height: 1.5;
      }
      .card small {
        color: var(--ortus-text-3);
        font-size: 12px;
      }
      .quote {
        font-size: 12px;
        color: var(--ortus-text-3);
        overflow-wrap: anywhere;
      }
      .card.active .quote {
        color: var(--ortus-orange);
      }
      .post b {
        font-weight: 600;
      }
      .time {
        font-size: 12px;
        color: var(--ortus-text-3);
      }
      .card .who {
        font-size: 13px;
        color: var(--ortus-text-3);
      }
      .card .who b {
        color: var(--ortus-text);
      }
      .fold {
        align-self: flex-start;
        min-block-size: 24px;
        padding: 0;
        border: 0;
        background: none;
        color: var(--ortus-text-3);
        font: inherit;
        font-size: 12px;
        cursor: pointer;
      }
      .fold:hover {
        color: var(--ortus-text);
      }
      .card input,
      .card textarea {
        block-size: 40px;
        border-radius: 10px;
        border: 1px solid var(--ortus-line-input);
        background: var(--ortus-bg);
        font-size: 14px;
      }
      .card textarea {
        block-size: auto;
        padding-block: 8px;
        padding-inline: 10px;
      }
      .row {
        display: flex;
        gap: 8px;
      }
      .row .button {
        flex: 1;
      }
      .actions {
        display: flex;
        gap: 8px;
        justify-content: flex-end;
      }
      .card .button {
        block-size: 36px;
        padding-inline: 12px;
        border-radius: 8px;
        font-size: 13px;
        font-weight: 500;
      }
      .card .button.primary {
        font-weight: 600;
      }
      .assigned {
        color: var(--ortus-accent);
      }
      textarea {
        inline-size: 100%;
        box-sizing: border-box;
        font: inherit;
      }
      .panel-head {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .panel-head h2 {
        flex: 1;
        margin: 0;
        font-size: 15px;
        font-weight: 600;
      }
      .panel-head h2:focus {
        outline: none;
      }
      .close {
        inline-size: 36px;
        block-size: 36px;
        padding: 0;
      }
      .versions-list {
        display: grid;
        gap: 4px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .versions-list li {
        display: flex;
        align-items: center;
        gap: 10px;
        padding-block: 8px;
      }
      .versions-list li + li {
        border-block-start: 1px solid var(--ortus-line);
      }
      .versions-list li > span {
        display: grid;
        flex: 1;
        min-inline-size: 0;
        gap: 2px;
      }
      .versions-list b {
        font-weight: 600;
        overflow-wrap: anywhere;
      }
      .version-text {
        max-block-size: 50vh;
        overflow: auto;
        padding: 12px;
        border-radius: 10px;
        background: var(--ortus-field, var(--ortus-bg));
        color: var(--ortus-text-2);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        line-height: 1.55;
      }
      dialog {
        inline-size: min(720px, 94vw);
        max-inline-size: calc(100vw - 16px);
        box-sizing: border-box;
        padding: 0;
        border-radius: 22px;
        border: 1px solid var(--ortus-line-strong);
        background: var(--ortus-surface);
        color: var(--ortus-text);
      }
      dialog::backdrop {
        background: rgb(0 0 0 / 0.55);
      }
      dialog form {
        display: grid;
        gap: 14px;
        padding: 26px;
      }
      dialog h2 {
        margin: 0;
        font-size: 20px;
      }
      dialog label {
        display: grid;
        gap: 6px;
        margin: 0;
        font-size: 13px;
        color: var(--ortus-text-2);
      }
      .steps {
        display: grid;
        gap: 10px;
      }
      .step {
        display: grid;
        grid-template-columns: 1fr 1fr 150px 110px;
        gap: 8px;
      }
      .error {
        margin: 0;
        color: var(--ortus-red);
        font-size: 14px;
      }
      .phone {
        display: none;
      }
      /* A phone: one pane at a time. The page fills the width; the
         comments, suggestions and versions are behind a button, with a
         way back. The header and the toolbar wrap. */
      @media (max-width: 720px) {
        :host {
          grid-template-columns: minmax(0, 1fr);
        }
        header {
          gap: 8px;
          margin-block: 8px 0;
          margin-inline: 8px;
          padding-block: 8px;
          padding-inline: 10px;
        }
        .crumb {
          min-block-size: 44px;
        }
        .name {
          flex: 1 1 140px;
          min-block-size: 44px;
        }
        header .button,
        .button {
          min-block-size: 44px;
        }
        .tools {
          margin-inline: 8px;
          padding: 4px;
        }
        .tools button,
        .tools select {
          min-block-size: 44px;
          min-inline-size: 44px;
        }
        .tools .spacer {
          display: none;
        }
        /* The menu opens under the toolbar, inside the screen. */
        .tools {
          position: relative;
        }
        .more {
          position: static;
        }
        [role="menu"] {
          inset-inline-end: 4px;
          max-inline-size: calc(100% - 8px);
          box-sizing: border-box;
        }
        .fold,
        select.mode,
        .tools [role^="menuitem"] {
          min-block-size: 44px;
        }
        .close {
          inline-size: 44px;
          block-size: 44px;
        }
        .card input {
          block-size: 44px;
        }
        .phone {
          display: inline-flex;
        }
        .body {
          grid-template-columns: minmax(0, 1fr);
          gap: 12px;
          padding-block: 12px;
          padding-inline: 8px;
        }
        .page {
          padding-block: 24px;
          padding-inline: 18px;
        }
        aside {
          display: none;
        }
        .body.notes .page,
        .body.notes > .error {
          display: none;
        }
        .body.notes aside {
          display: flex;
        }
        .notes-back {
          align-self: flex-start;
          inline-size: auto;
          gap: 6px;
        }
        .ProseMirror .tableWrapper {
          overflow-x: auto;
        }
        .step select {
          min-block-size: 44px;
        }
        .step {
          grid-template-columns: minmax(0, 1fr);
          padding-block-end: 8px;
          border-block-end: 1px solid var(--ortus-line);
        }
        dialog form {
          padding: 16px;
        }
      }
    `,
  ];

  private readonly localize = new LocalizeController(this);
  @state() private opened: Opened | null = null;
  @state() private mode: Mode = "editing";
  @state() private people: Here[] = [];
  @state() private saved = true;
  /** A change could not be sent; it is being tried again. */
  @state() private trouble = false;
  @state() private list: Suggestion[] = [];
  @state() private comments: Comment[] = [];
  @state() private error = "";
  @state() private draftComment: { quote: string; from: number; to: number } | null = null;
  @state() private steps: { email: string; title: string; due: string; kind: "approve" | "sign" }[] = [{ email: "", title: "", due: "", kind: "approve" }];
  @state() private caseRef = "";
  @state() private channelRef = "";
  /** An administrator with the records app may publish a must-read. */
  @state() private canPublish = false;
  @state() private published = false;
  /** On a phone: the comments and suggestions show instead of the page. */
  @state() private notesOpen = false;
  /** The folder the document is in (Drive's id), for the way back. */
  @state() private folder = "";
  @state() private moreOpen = false;
  /** The version history shows in place of the comments. */
  @state() private versionsOpen = false;
  @state() private versions: Version[] | null = null;
  @state() private shownVersion: (Version & { text: string }) | null = null;
  /** Threads opened by a click (the others show their first comment). */
  @state() private unfolded = new Set<string>();
  /** The thread whose passage the cursor is in. */
  @state() private activeThread = "";
  @query(".page") private page!: HTMLElement;
  private view: EditorView | null = null;
  private sync: Sync | null = null;

  /** The document to open (another app shows it: a call's stage); by
   * default the address's ?doc=. */
  @property() doc = "";
  /** Shown inside another screen: no way back, no sharing or approval. */
  @property({ type: Boolean, reflect: true }) embedded = false;

  private docId(): string {
    return this.doc || (new URLSearchParams(location.search).get("doc") ?? "");
  }

  override connectedCallback(): void {
    super.connectedCallback();
    // Moved within the page (the shell re-attaches app elements): the
    // editor carries on as it was.
    if (this.view) return;
    void this.load();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    // Only a real departure ends the editor.
    window.setTimeout(() => {
      if (this.isConnected) return;
      this.sync?.close();
      this.view?.destroy();
      this.sync = null;
      this.view = null;
    }, 0);
  }

  private canEdit(): boolean {
    return this.opened?.role === "edit" || this.opened?.role === "owner";
  }

  private async load(): Promise<void> {
    try {
      const opened = await call<Opened>("GET", `/docs/documents/${encodeURIComponent(this.docId())}`);
      this.opened = opened;
      this.mode = this.canEdit() ? "editing" : opened.role === "comment" ? "suggesting" : "viewing";
      await this.updateComplete;
      this.mount(opened);
      // Focus would be lost with the page that opened the document: it
      // goes to the name (selected in a new one, to type over). Not to the
      // text, which would show a cursor to everyone else here.
      const name = this.renderRoot.querySelector<HTMLInputElement>(".name");
      if (history.state?.fresh && this.canEdit()) {
        name?.focus();
        name?.select();
        history.replaceState(null, "", location.href);
      } else if (!document.activeElement || document.activeElement === document.body) name?.focus();
      if (!this.embedded) void this.findFolder();
      // A notification of a reply opens its thread.
      const asked = this.embedded ? null : new URLSearchParams(location.search).get("comment");
      if (asked) this.unfolded = new Set([asked]);
      await this.loadComments();
      const [me, apps] = await Promise.all([call<{ role: string }>("GET", "/me"), call<{ apps: { id: string }[] }>("GET", "/apps")]);
      this.canPublish = (me.role === "admin" || me.role === "owner") && apps.apps.some((a) => a.id === "records");
    } catch (e) {
      this.error = e instanceof ApiError ? e.message : String(e);
    }
  }

  /** The folder the document is in, from Drive (its parent); without it
   * the way back goes to Drive's start. */
  private async findFolder(): Promise<void> {
    try {
      const item = await call<{ parent?: string | null }>("GET", `/drive/items/${encodeURIComponent(this.docId())}`);
      this.folder = item.parent ?? "";
    } catch {
      this.folder = "";
    }
  }

  private async loadComments(): Promise<void> {
    this.comments = (await call<{ comments: Comment[] }>("GET", `/docs/documents/${encodeURIComponent(this.docId())}/comments`)).comments;
  }

  private mount(opened: Opened): void {
    const writer = opened.role !== "view";
    const sync = new Sync(opened.id, writer, () => this.view?.state.doc.toJSON(), this.canEdit());
    this.sync = sync;
    sync.onPeople = (list) => (this.people = list);
    sync.onSaved = (saved) => (this.saved = saved);
    sync.onTrouble = (trouble) => (this.trouble = trouble);
    sync.onGone = () => location.reload();
    sync.start(opened);
    const fragment = sync.doc.getXmlFragment("prosemirror");
    // What one is doing goes with one's presence: the others see who is
    // editing and who is only viewing.
    sync.awareness.setLocalStateField("user", { name: opened.me.name, color: tone(opened.me.name), mode: this.mode });
    const item = schema.nodes.list_item!;
    const view = new EditorView(
      { mount: this.page },
      {
        state: EditorState.create({
          schema,
          plugins: [
            ySyncPlugin(fragment),
            // Cursors drawn with style properties (the CSP refuses style attributes).
            yCursorPlugin(sync.awareness, {
              cursorBuilder: (user: { name?: string; color?: string }) => {
                const caret = document.createElement("span");
                caret.className = "ProseMirror-yjs-cursor";
                caret.style.borderColor = user.color ?? "#a5b4ff";
                const label = document.createElement("div");
                label.style.backgroundColor = user.color ?? "#a5b4ff";
                label.textContent = user.name ?? "";
                caret.append(document.createTextNode("⁠"), label, document.createTextNode("⁠"));
                return caret;
              },
              selectionBuilder: () => ({ class: "ProseMirror-yjs-selection" }),
            }),
            yUndoPlugin(),
            keymap({
              "Mod-z": undo,
              "Mod-y": redo,
              "Mod-Shift-z": redo,
              "Mod-b": toggleMark(schema.marks.strong!),
              "Mod-i": toggleMark(schema.marks.em!),
              "Mod-Shift-8": this.toggleList,
              Enter: splitListItem(item),
              // In a table, Tab goes to the next cell (a new row after the
              // last); in a list it indents the item.
              Tab: (state, dispatch) => goToNextCell(1)(state, dispatch) || (addRowAfter(state, dispatch && ((tr) => dispatch(tr))) && this.view !== null && goToNextCell(1)(this.view.state, dispatch)) || (this.canEdit() && sinkListItem(item)(state, dispatch)),
              "Shift-Tab": (state, dispatch) => goToNextCell(-1)(state, dispatch) || (this.canEdit() && liftListItem(item)(state, dispatch)),
            }),
            keymap(baseKeymap),
            columnResizing(),
            tableEditing(),
          ],
        }),
        editable: () => this.mode !== "viewing",
        // The view the transaction is for (it may still be in construction).
        dispatchTransaction: ((host) =>
          function (this: EditorView, tr: Transaction) {
            host.dispatch(tr, this);
          })(this),
        attributes: { "aria-label": opened.name, role: "textbox", "aria-multiline": "true" },
      },
    );
    this.view = view;
    this.list = suggestions(view.state.doc);
  }

  private dispatch(tr: Transaction, on?: EditorView): void {
    const view = on ?? this.view;
    if (!view) return;
    let applied = tr;
    if (this.mode === "suggesting") {
      const rewritten = asSuggestion(view.state, tr, this.opened?.me.name ?? "");
      if (rewritten) applied = rewritten;
    } else if (this.opened?.role === "comment" && tr.docChanged && !remote(tr) && !tr.getMeta("suggest") && !tr.getMeta("comment")) {
      // Commenters change the text only by suggesting.
      return;
    }
    view.updateState(view.state.apply(applied));
    if (applied.docChanged) this.list = suggestions(view.state.doc);
    // The thread of the passage the cursor is in stands out.
    const mark = view.state.selection.$from.marks().find((m) => m.type === schema.marks.comment);
    this.activeThread = (mark?.attrs.id as string | undefined) ?? "";
  }

  private command(cmd: Command): void {
    if (!this.view) return;
    cmd(this.view.state, (tr) => this.dispatch(tr));
    this.view.focus();
  }

  /** Editing, suggesting or viewing: the text follows, and so does what
   *  the others see of one. */
  private setMode(mode: Mode): void {
    this.mode = mode;
    this.view?.setProps({});
    const awareness = this.sync?.awareness;
    const user = (awareness?.getLocalState() as { user?: Record<string, unknown> } | null)?.user;
    awareness?.setLocalStateField("user", { ...user, mode });
  }

  private block(kind: string): void {
    if (kind === "p") this.command(setBlockType(schema.nodes.paragraph!));
    else this.command(setBlockType(schema.nodes.heading!, { level: Number(kind) }));
  }

  private inBulletList(st: EditorState): boolean {
    const { $from } = st.selection;
    for (let d = $from.depth; d > 0; d--) if ($from.node(d).type === schema.nodes.bullet_list) return true;
    return false;
  }

  /** Bulleted list on or off for the selected paragraphs. */
  private readonly toggleList: Command = (state, dispatch) => (!this.canEdit() || this.mode === "viewing" ? false : this.inBulletList(state) ? liftListItem(schema.nodes.list_item!)(state, dispatch) : wrapInList(schema.nodes.bullet_list!)(state, dispatch));

  private insertTable(): void {
    const { table, table_row: row, table_cell: cell, table_header: head, paragraph } = schema.nodes;
    const cells = (type: typeof cell, n: number) => Array.from({ length: n }, () => type!.create(null, paragraph!.create()));
    const node = table!.create(null, [row!.create(null, cells(head, 3)), row!.create(null, cells(cell, 3)), row!.create(null, cells(cell, 3))]);
    this.command((state, dispatch) => {
      const from = state.selection.from;
      const tr = state.tr.replaceSelectionWith(node);
      // The cursor goes to the first cell.
      let at = -1;
      tr.doc.nodesBetween(Math.max(0, from - 2), tr.doc.content.size, (n, pos) => {
        if (at < 0 && n.type === table) at = pos;
        return at < 0;
      });
      if (at >= 0) tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
      dispatch?.(tr.scrollIntoView());
      return true;
    });
  }

  private startComment(): void {
    const view = this.view;
    if (!view) return;
    const { from, to } = view.state.selection;
    if (from === to) {
      this.error = t(this.localize, "selectFirst");
      return;
    }
    this.error = "";
    this.draftComment = { quote: view.state.doc.textBetween(from, to, " ").slice(0, 300), from, to };
    this.versionsOpen = false;
    this.notesOpen = true;
  }

  private async saveComment(e: Event): Promise<void> {
    e.preventDefault();
    const draft = this.draftComment;
    const view = this.view;
    if (!draft || !view) return;
    const form = e.target as HTMLFormElement;
    const body = (form.querySelector("textarea") as HTMLTextAreaElement).value;
    const assign = (form.querySelector("input") as HTMLInputElement).value;
    try {
      const r = await call<{ thread: string; comments: Comment[] }>("POST", `/docs/documents/${encodeURIComponent(this.docId())}/comments`, { body, quote: draft.quote, assign: assign || undefined });
      const tr = view.state.tr.addMark(draft.from, draft.to, schema.marks.comment!.create({ id: r.thread })).setMeta("comment", true);
      this.dispatch(tr);
      this.comments = r.comments;
      this.draftComment = null;
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  private async reply(thread: string, form: HTMLFormElement): Promise<void> {
    const body = (form.querySelector("input") as HTMLInputElement).value;
    if (!body.trim()) return;
    const r = await call<{ comments: Comment[] }>("POST", `/docs/documents/${encodeURIComponent(this.docId())}/comments`, { thread, body });
    this.comments = r.comments;
    this.unfolded = new Set([...this.unfolded, thread]);
    form.reset();
  }

  private async resolve(thread: string): Promise<void> {
    this.comments = (await call<{ comments: Comment[] }>("POST", `/docs/documents/${encodeURIComponent(this.docId())}/comments/${thread}/resolve`)).comments;
  }

  private decide(s: Suggestion, accept: boolean): void {
    if (!this.view) return;
    this.dispatch(settle(this.view.state, s.id, accept));
  }

  private async rename(name: string): Promise<void> {
    if (!name.trim() || name === this.opened?.name) return;
    try {
      await call("PATCH", `/docs/documents/${encodeURIComponent(this.docId())}`, { name });
      if (this.opened) this.opened = { ...this.opened, name };
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  private async sendForApproval(e: Event): Promise<void> {
    e.preventDefault();
    if (this.list.length) {
      this.error = t(this.localize, "settleFirst");
      return;
    }
    try {
      await this.sync?.settle();
      const steps = this.steps.filter((s) => s.email.trim()).map((s) => ({ email: s.email.trim(), title: s.title.trim(), dueAt: s.due ? Date.parse(s.due) : undefined, kind: s.kind }));
      await call("POST", `/docs/documents/${encodeURIComponent(this.docId())}/reviews`, { steps, case: this.caseRef.trim() || undefined, channel: this.channelRef.trim() || undefined });
      this.renderRoot.querySelector<HTMLDialogElement>("dialog.approval")?.close();
      const opened = await call<Opened>("GET", `/docs/documents/${encodeURIComponent(this.docId())}`);
      if (this.opened) this.opened = { ...this.opened, review: opened.review };
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  private async publish(e: Event): Promise<void> {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const groups = (form.elements.namedItem("groups") as HTMLInputElement).value.split(",").map((g) => g.trim()).filter(Boolean);
    const note = (form.elements.namedItem("note") as HTMLInputElement).value;
    try {
      await call("POST", "/records/must-read", { title: this.opened?.name, note, body: this.view?.state.doc.toJSON(), source: `/docs?doc=${encodeURIComponent(this.docId())}`, groups });
      this.published = true;
      this.renderRoot.querySelector<HTMLDialogElement>("dialog.publish")?.close();
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  private async withdraw(): Promise<void> {
    const review = this.opened?.review as { id: string } | null | undefined;
    if (!review) return;
    try {
      await call("POST", `/docs/reviews/${encodeURIComponent(review.id)}/cancel`);
      const opened = await call<Opened>("GET", `/docs/documents/${encodeURIComponent(this.docId())}`);
      if (this.opened) this.opened = { ...this.opened, review: opened.review };
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  private async toggleVersions(): Promise<void> {
    if (this.versionsOpen) {
      this.closeVersions();
      return;
    }
    this.versionsOpen = true;
    this.notesOpen = true;
    this.shownVersion = null;
    this.versions = null;
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>(".versions h2")?.focus();
    await this.loadVersions();
  }

  private closeVersions(): void {
    this.versionsOpen = false;
    this.notesOpen = false;
    this.shownVersion = null;
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>("header .versions-button")?.focus());
  }

  private async loadVersions(): Promise<void> {
    try {
      this.versions = (await call<{ versions: Version[] }>("GET", `/docs/documents/${encodeURIComponent(this.docId())}/versions`)).versions;
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  /** Names the document as it is now: everything sent and folded in first. */
  private async saveVersion(e: Event): Promise<void> {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const name = (form.elements.namedItem("version") as HTMLInputElement).value.trim();
    try {
      await this.sync?.settle();
      await call("POST", `/docs/documents/${encodeURIComponent(this.docId())}/versions`, { name });
      form.reset();
      await this.loadVersions();
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  /** A version's text, to read (there is no going back to it). */
  private async showVersion(v: Version): Promise<void> {
    try {
      const r = await call<{ before: string }>("GET", `/docs/documents/${encodeURIComponent(this.docId())}/changes?since=${v.n}`);
      this.shownVersion = { ...v, text: r.before };
      await this.updateComplete;
      this.renderRoot.querySelector<HTMLElement>(".version-text")?.focus();
    } catch (err) {
      this.error = err instanceof ApiError ? err.message : String(err);
    }
  }

  private async openMore(): Promise<void> {
    this.moreOpen = !this.moreOpen;
    if (!this.moreOpen) return;
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>('[role="menu"] [role^="menuitem"]:not([disabled])')?.focus();
  }

  /** A menu item's action, with the menu closed first. */
  private pick(action: () => void): void {
    this.moreOpen = false;
    action();
  }

  private isActive(mark: "strong" | "em"): boolean {
    const st = this.view?.state;
    if (!st) return false;
    const type = schema.marks[mark]!;
    const { from, to, empty, $from } = st.selection;
    return empty ? !!type.isInSet(st.storedMarks ?? $from.marks()) : st.doc.rangeHasMark(from, to, type);
  }

  private versionName(v: Version): string {
    return v.name || t(this.localize, "versionN", { n: v.n });
  }

  private renderVersions(lang: string) {
    const shown = this.shownVersion;
    return html`<aside class="versions" aria-label=${t(this.localize, "versionHistory")}>
      <div class="panel-head">
        <h2 tabindex="-1">${t(this.localize, "versionHistory")}</h2>
        <button class="button close" aria-label=${t(this.localize, "close")} title=${t(this.localize, "close")} @click=${this.closeVersions}><span aria-hidden="true">✕</span></button>
      </div>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${shown
        ? html`<section class="card" aria-label=${this.versionName(shown)}>
            <span class="who"><b>${this.versionName(shown)}</b> · ${[shown.by, stamp(shown.at, lang)].filter(Boolean).join(", ")}</span>
            <small>${t(this.localize, "readOnlyVersion")}</small>
            <div class="version-text" tabindex="0" role="document" aria-label=${t(this.localize, "versionText", { name: this.versionName(shown) })}>${shown.text}</div>
            <div class="actions"><button class="button" @click=${() => (this.shownVersion = null)}>${t(this.localize, "allVersions")}</button></div>
          </section>`
        : html`${this.canEdit()
              ? html`<form class="card" aria-label=${t(this.localize, "saveVersion")} @submit=${this.saveVersion}>
                  <input class="input" name="version" maxlength="100" aria-label=${t(this.localize, "versionName")} placeholder=${t(this.localize, "versionName")} />
                  <div class="actions"><button class="button primary">${t(this.localize, "saveVersion")}</button></div>
                </form>`
              : nothing}
            <section class="card" aria-label=${t(this.localize, "namedVersions")}>
              ${this.versions === null
                ? nothing
                : this.versions.length
                  ? html`<ul class="versions-list">
                      ${this.versions.map(
                        (v) => html`<li>
                          <span><b>${this.versionName(v)}</b><small>${[v.by, stamp(v.at, lang)].filter(Boolean).join(", ")}</small></span>
                          <button class="button" aria-label=${t(this.localize, "viewVersion", { name: this.versionName(v) })} @click=${() => this.showVersion(v)}>${t(this.localize, "view")}</button>
                        </li>`,
                      )}
                    </ul>`
                  : html`<small>${t(this.localize, "noVersions")}</small>`}
            </section>`}
    </aside>`;
  }

  private renderNotes(o: Opened, lang: string, threads: string[]) {
    return html`<aside aria-label=${t(this.localize, "notes")}>
      <button class="button phone notes-back" @click=${() => (this.notesOpen = false)}><span aria-hidden="true">${document.dir === "rtl" ? "›" : "‹"}</span>${t(this.localize, "back")}</button>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${this.draftComment
        ? html`<form class="card active" @submit=${this.saveComment} aria-label=${t(this.localize, "newComment")}>
            <span class="quote">“${this.draftComment.quote}”</span>
            <textarea class="input" rows="3" required aria-label=${t(this.localize, "comment")}></textarea>
            <input class="input" type="email" placeholder=${t(this.localize, "assignTo")} aria-label=${t(this.localize, "assignTo")} />
            <div class="actions"><button type="button" class="button" @click=${() => (this.draftComment = null)}>${t(this.localize, "cancel")}</button><button class="button primary">${t(this.localize, "comment")}</button></div>
          </form>`
        : nothing}
      ${this.list.map(
        (s) => html`<section class="card" aria-label=${t(this.localize, "suggestionBy", { who: s.author })}>
          <span class="who"><b>${s.author}</b> ${t(this.localize, "suggested")} · ${ago(s.at, lang)}</span>
          <p>${s.deleted && s.inserted ? t(this.localize, "replace", { old: s.deleted, new: s.inserted }) : s.inserted ? t(this.localize, "insert", { new: s.inserted }) : t(this.localize, "remove", { old: s.deleted })}</p>
          ${this.canEdit() ? html`<div class="row"><button class="button primary" @click=${() => this.decide(s, true)}>${t(this.localize, "accept")}</button><button class="button" @click=${() => this.decide(s, false)}>${t(this.localize, "reject")}</button></div>` : nothing}
        </section>`,
      )}
      ${threads.map((thread) => {
        const posts = this.comments.filter((c) => c.thread === thread);
        const first = posts[0]!;
        const active = thread === this.activeThread;
        // A thread with replies shows its first comment and how many
        // replies there are; a click opens it.
        const open = posts.length === 1 || active || this.unfolded.has(thread);
        return html`<section class="card ${active ? "active" : ""}" aria-label=${t(this.localize, "commentBy", { who: first.author })}>
          ${first.quote ? html`<span class="quote">“${first.quote}”</span>` : nothing}
          ${(open ? posts : [first]).map((p) => html`<p class="post"><b>${p.author}</b> <span class="time">${when(p.at, lang)}</span><br />${p.body}</p>`)}
          ${first.assignedTo ? html`<small class="assigned">${t(this.localize, "assignedTo", { who: first.assignedTo })}</small>` : nothing}
          ${open
            ? o.role !== "view"
              ? html`<form class="reply" @submit=${(e: Event) => (e.preventDefault(), this.reply(thread, e.target as HTMLFormElement))}>
                  <input class="input" aria-label=${t(this.localize, "reply")} placeholder=${t(this.localize, "reply")} />
                  <div class="actions"><button type="button" class="button" @click=${() => this.resolve(thread)}>${t(this.localize, "resolve")}</button><button class="button primary">${t(this.localize, "reply")}</button></div>
                </form>`
              : nothing
            : html`<button class="fold" aria-expanded="false" @click=${() => (this.unfolded = new Set([...this.unfolded, thread]))}>${t(this.localize, "replies", { count: posts.length - 1 })}</button>`}
        </section>`;
      })}
    </aside>`;
  }

  override render() {
    const o = this.opened;
    if (!o) return html`${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}`;
    const lang = document.documentElement.lang || "en";
    const review = o.review as { state: string } | null | undefined;
    const stateKey: DocsKey = review?.state === "open" ? "inReview" : review?.state === "approved" ? "approved" : "draft";
    const modes: [Mode, DocsKey][] = [
      ["editing", "editing"],
      ["suggesting", "suggesting"],
      ["viewing", "viewing"],
    ];
    const allowed = modes.filter(([m]) => (m === "editing" ? this.canEdit() : m === "suggesting" ? o.role !== "view" : true));
    // One face per person: what they do is the most of what their open
    // editors do (one's own is what this one does now).
    const here = new Map<string, { name: string; mode: string }>();
    for (const p of this.people) {
      const mode = p.client === this.sync?.client ? this.mode : (p.mode ?? "viewing");
      const was = here.get(p.user);
      if (!was || (RANK[mode] ?? 0) > (RANK[was.mode] ?? 0)) here.set(p.user, { name: p.name ?? "?", mode });
    }
    const threads = [...new Set(this.comments.filter((c) => !c.resolved).map((c) => c.thread))];
    const folderName = o.path.length ? o.path[o.path.length - 1]! : t(this.localize, "drive");
    const pill = this.trouble ? "trouble" : this.saved ? "saved" : "saving";
    const inList = this.view ? this.inBulletList(this.view.state) : false;
    const approval = !this.embedded && this.canEdit();
    return html`<header>
        ${this.embedded ? nothing : html`<a class="crumb" href=${this.folder && o.path.length ? `/drive?folder=${encodeURIComponent(this.folder)}` : "/drive"} title=${o.path.join(" / ")}>${folderName}<span aria-hidden="true">/</span></a>`}
        <input class="name" aria-label=${t(this.localize, "docName")} .value=${o.name} ?readonly=${!this.canEdit()} @change=${(e: Event) => this.rename((e.target as HTMLInputElement).value)} />
        <span class="pill ${pill}" role="status">${t(this.localize, pill === "trouble" ? "notSaved" : pill === "saved" ? "saved" : "saving")}</span>
        ${o.label ? html`<span class="chip label">${o.label.toUpperCase()}</span>` : nothing}
        <span class="chip">${t(this.localize, stateKey)}</span>
        <span class="people" role="group" aria-label=${t(this.localize, "hereNow")}>
          ${[...here.values()].map(({ name, mode }) => {
            const said = t(this.localize, mode === "editing" ? "isEditing" : mode === "suggesting" ? "isSuggesting" : "isViewing", { who: name });
            return html`<span role="img" class=${mode} aria-label=${said} title=${said} .style=${`background: ${tone(name)}`}>${initials(name)}</span>`;
          })}
        </span>
        <select class="mode" aria-label=${t(this.localize, "mode")} .value=${this.mode} @change=${(e: Event) => this.setMode((e.target as HTMLSelectElement).value as Mode)}>
          ${allowed.map(([m, key]) => html`<option value=${m} ?selected=${m === this.mode}>${t(this.localize, key)}</option>`)}
        </select>
        <button class="button quiet phone notes-toggle" aria-expanded=${this.notesOpen && !this.versionsOpen ? "true" : "false"} @click=${() => ((this.versionsOpen = false), (this.notesOpen = !this.notesOpen))}>${t(this.localize, "notes")} (${this.list.length + threads.length})</button>
        ${this.embedded
          ? nothing
          : html`<button class="button quiet versions-button" aria-expanded=${this.versionsOpen ? "true" : "false"} @click=${this.toggleVersions}>${t(this.localize, "versionHistory")}</button>
              <button class="button primary" @click=${() => location.assign(`/drive?file=${encodeURIComponent(o.id)}&share=1`)}>${t(this.localize, "share")}</button>`}
      </header>
      <div class="tools" role="toolbar" aria-label=${t(this.localize, "format")}>
        <select aria-label=${t(this.localize, "style")} @change=${(e: Event) => this.block((e.target as HTMLSelectElement).value)}>
          <option value="p">${t(this.localize, "text")}</option>
          <option value="1">${t(this.localize, "heading1")}</option>
          <option value="2">${t(this.localize, "heading2")}</option>
        </select>
        <button class="bold" aria-label=${t(this.localize, "bold")} title=${t(this.localize, "bold")} aria-pressed=${this.isActive("strong") ? "true" : "false"} @click=${() => this.command(toggleMark(schema.marks.strong!))}>B</button>
        <button class="italic" aria-label=${t(this.localize, "italic")} title=${t(this.localize, "italic")} aria-pressed=${this.isActive("em") ? "true" : "false"} @click=${() => this.command(toggleMark(schema.marks.em!))}>I</button>
        <button class="icon" aria-label=${t(this.localize, "bulletList")} title=${t(this.localize, "bulletList")} aria-keyshortcuts="Control+Shift+8 Meta+Shift+8" aria-pressed=${inList ? "true" : "false"} ?disabled=${!this.canEdit()} @click=${() => this.command(this.toggleList)}><span aria-hidden="true">•</span></button>
        <button class="icon" aria-label=${t(this.localize, "insertTable")} title=${t(this.localize, "insertTable")} @click=${this.insertTable}><span aria-hidden="true">▦</span></button>
        <button @click=${this.startComment}>${t(this.localize, "comment")}</button>
        <span class="spacer"></span>
        <div
          class="more"
          @focusout=${(e: FocusEvent) => {
            const next = e.relatedTarget as Node | null;
            if (!next || !(e.currentTarget as HTMLElement).contains(next)) this.moreOpen = false;
          }}
        >
          <button aria-haspopup="menu" aria-expanded=${this.moreOpen ? "true" : "false"} @click=${this.openMore}>${t(this.localize, "more")} <span aria-hidden="true">▾</span></button>
          ${this.moreOpen
            ? html`<div role="menu" aria-label=${t(this.localize, "more")} @keydown=${(e: KeyboardEvent) => menuKeys(e, () => (this.moreOpen = false))}>
                <button role="menuitemcheckbox" aria-checked=${this.mode === "suggesting" ? "true" : "false"} ?disabled=${o.role === "view"} @click=${() => this.pick(() => this.setMode(this.mode === "suggesting" ? (this.canEdit() ? "editing" : "suggesting") : "suggesting"))}><span class="tick" aria-hidden="true">${this.mode === "suggesting" ? "✓" : ""}</span>${t(this.localize, "suggestChanges")}</button>
                <button role="menuitem" @click=${() => this.pick(() => this.command(addRowAfter))}><span class="tick" aria-hidden="true"></span>${t(this.localize, "addRow")}</button>
                <hr />
                <button role="menuitem" @click=${() => this.pick(() => this.view && downloadDocx(o.name, this.view.state.doc.toJSON()))}><span class="tick" aria-hidden="true"></span>${t(this.localize, "downloadWord")}</button>
                <button role="menuitem" @click=${() => this.pick(() => printPdf(o.name, this.page))}><span class="tick" aria-hidden="true"></span>${t(this.localize, "pdf")}</button>
                ${approval || this.canPublish ? html`<hr />` : nothing}
                ${approval && review?.state !== "open" ? html`<button role="menuitem" @click=${() => this.pick(() => this.renderRoot.querySelector<HTMLDialogElement>("dialog.approval")?.showModal())}><span class="tick" aria-hidden="true"></span>${t(this.localize, "sendForApproval")}</button>` : nothing}
                ${approval && review?.state === "open" ? html`<button role="menuitem" @click=${() => this.pick(() => void this.withdraw())}><span class="tick" aria-hidden="true"></span>${t(this.localize, "withdraw")}</button>` : nothing}
                ${this.canPublish && !this.embedded ? html`<button role="menuitem" ?disabled=${this.published} @click=${() => this.pick(() => this.renderRoot.querySelector<HTMLDialogElement>("dialog.publish")?.showModal())}><span class="tick" aria-hidden="true">${this.published ? "✓" : ""}</span>${this.published ? t(this.localize, "publishedMustRead") : t(this.localize, "publishMustRead")}</button>` : nothing}
              </div>`
            : nothing}
        </div>
      </div>
      <div class="body ${this.notesOpen ? "notes" : ""}">
        ${this.error && !this.notesOpen ? html`<p class="error phone" role="alert">${this.error}</p>` : nothing}
        <div class="page"></div>
        ${this.versionsOpen ? this.renderVersions(lang) : this.renderNotes(o, lang, threads)}
      </div>
      <dialog class="publish" aria-label=${t(this.localize, "publishMustRead")}>
        <form @submit=${this.publish}>
          <h2>${t(this.localize, "publishMustRead")}</h2>
          <p>${t(this.localize, "publishLead")}</p>
          <label>${t(this.localize, "publishGroups")}<input class="input" name="groups" placeholder=${t(this.localize, "everyone")} /></label>
          <label>${t(this.localize, "publishNote")}<input class="input" name="note" /></label>
          ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
          <div class="row"><button type="button" class="button" @click=${() => this.renderRoot.querySelector<HTMLDialogElement>("dialog.publish")?.close()}>${t(this.localize, "cancel")}</button><button class="button primary">${t(this.localize, "publish")}</button></div>
        </form>
      </dialog>
      <dialog class="approval" aria-label=${t(this.localize, "sendForApproval")}>
        <form @submit=${this.sendForApproval}>
          <h2>${t(this.localize, "sendForApproval")}</h2>
          <p>${t(this.localize, "routeLead")}</p>
          <div class="steps">
            ${this.steps.map(
              (s, i) => html`<div class="step">
                <input class="input" type="email" placeholder=${t(this.localize, "reviewer")} aria-label=${t(this.localize, "reviewerN", { n: i + 1 })} .value=${s.email} @input=${(e: Event) => (this.steps = this.steps.map((x, j) => (j === i ? { ...x, email: (e.target as HTMLInputElement).value } : x)))} />
                <input class="input" placeholder=${t(this.localize, "stepTitle")} aria-label=${t(this.localize, "stepTitleN", { n: i + 1 })} .value=${s.title} @input=${(e: Event) => (this.steps = this.steps.map((x, j) => (j === i ? { ...x, title: (e.target as HTMLInputElement).value } : x)))} />
                <input class="input" type="datetime-local" aria-label=${t(this.localize, "dueN", { n: i + 1 })} .value=${s.due} @input=${(e: Event) => (this.steps = this.steps.map((x, j) => (j === i ? { ...x, due: (e.target as HTMLInputElement).value } : x)))} />
                <select class="input" aria-label=${t(this.localize, "kindN", { n: i + 1 })} .value=${s.kind} @change=${(e: Event) => (this.steps = this.steps.map((x, j) => (j === i ? { ...x, kind: (e.target as HTMLSelectElement).value as "approve" | "sign" } : x)))}>
                  <option value="approve" ?selected=${s.kind === "approve"}>${t(this.localize, "approves")}</option>
                  <option value="sign" ?selected=${s.kind === "sign"}>${t(this.localize, "signs")}</option>
                </select>
              </div>`,
            )}
          </div>
          <button type="button" class="button" @click=${() => (this.steps = [...this.steps, { email: "", title: "", due: "", kind: "approve" }])}>${t(this.localize, "addStep")}</button>
          <label>${t(this.localize, "caseRef")}<input class="input" .value=${this.caseRef} placeholder="2026/EM/0114" @input=${(e: Event) => (this.caseRef = (e.target as HTMLInputElement).value)} /></label>
          <label>${t(this.localize, "tellChannel")}<input class="input" .value=${this.channelRef} placeholder="#flood-response" @input=${(e: Event) => (this.channelRef = (e.target as HTMLInputElement).value)} /></label>
          ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
          <div class="row"><button type="button" class="button" @click=${() => this.renderRoot.querySelector<HTMLDialogElement>("dialog.approval")?.close()}>${t(this.localize, "cancel")}</button><button class="button primary">${t(this.localize, "send")}</button></div>
        </form>
      </dialog>`;
  }
}
