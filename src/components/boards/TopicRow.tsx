import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowDownAZ,
  CheckSquare,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Filter,
  GripVertical,
  MessageSquare,
  Pin,
  PinOff,
  Plus,
} from "lucide-react";
import { BoardTopicViewMenu } from "@/components/boards/BoardTopicViewMenu";
import { FieldValueChips, TopicFieldEditor } from "@/components/boards/TopicFieldEditor";
import { useTopicActions } from "@/components/boards/topicActions";
import {
  displayTopicCode,
  effectiveUnread,
  commentPreviewText,
  formatTopicTime,
  visibleTopicItems,
} from "@/lib/boards/sections";
import { useBoardsStore } from "@/lib/boards/store";
import type { Board, BoardField, BoardTopic, TopicSection } from "@/lib/boards/types";
import type { BoardTopicViewPrefs, TopicFieldFilters } from "@/lib/boards/topicView";
import { fmt } from "@/lib/format";
import { useStore } from "@/state/store";

/** Stała szerokość komórki pola — nagłówek i wiersze muszą się zgadzać. */
export const TOPIC_FIELD_COL_CLASS = "w-[5.75rem] shrink-0 truncate px-0.5 text-[11px]";
/** Gutter przeciągania (zawsze zarezerwowany). */
export const TOPIC_DRAG_GUTTER = "w-5 shrink-0";
/** Gutter przypięcia (zawsze zarezerwowany — kolumny się nie ruszają). */
export const TOPIC_PIN_GUTTER = "w-7 shrink-0";
export const TOPIC_TIME_SLOT = "w-11 shrink-0 text-right text-[10px] text-ink-faint";
export const TOPIC_META_DOT = "w-2.5 shrink-0";
/** Stała szerokość chevron/meta — żeby kolumny rodzica i podtematu się zgadzały. */
export const TOPIC_TREE_GUTTER = "w-4 shrink-0";
/** Slot „+ podtemat” — zawsze zarezerwowany, żeby kolumny pól nie skakały. */
export const TOPIC_ADD_CHILD_SLOT = "w-6 shrink-0";
/** Wcięcie samego tytułu/podglądu podtematu (nie kolumn pól). */
const TOPIC_CHILD_TITLE_INDENT = "pl-3";

/** Spójny chip narzędzi belki (sort / filtr / widok). */
const HEADER_TOOL =
  "inline-flex h-6 max-w-[8.5rem] shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition hover:bg-surface-raised hover:text-ink-light";
const HEADER_TOOL_IDLE = `${HEADER_TOOL} text-ink-faint`;
const HEADER_TOOL_ACTIVE = `${HEADER_TOOL} bg-accent/10 text-accent hover:bg-accent/15 hover:text-accent`;
const HEADER_COL_LABEL =
  "flex w-full min-w-0 max-w-full items-center gap-1 overflow-hidden text-left text-[10px] font-medium tracking-wide text-ink-faint transition hover:text-ink-light";
const HEADER_COL_LABEL_ACTIVE =
  "flex w-full min-w-0 max-w-full items-center gap-1 overflow-hidden text-left text-[10px] font-medium tracking-wide text-accent transition hover:text-accent";

function authorLabel(board: Board, userId: string | undefined, myUserId: string | null): string {
  if (!userId) return "";
  if (userId === myUserId) return "Ty";
  const name = board.members.find((m) => m.userId === userId)?.displayName?.trim();
  return name ? name.split(/\s+/)[0]! : "";
}

export function SortModeChip({
  prefs,
  fields,
  onChange,
}: {
  prefs: BoardTopicViewPrefs;
  fields: BoardField[];
  onChange: (next: BoardTopicViewPrefs) => void;
}) {
  const sort = prefs.sort;
  const fieldName =
    sort.mode === "field" ? fields.find((f) => f.id === sort.fieldId)?.name : null;

  if (sort.mode === "field" && fieldName) {
    return (
      <button
        type="button"
        onClick={() => onChange({ ...prefs, sort: { mode: "manual" } })}
        className={HEADER_TOOL_ACTIVE}
        title={`Sort wg „${fieldName}”. Kliknij: kolejność ręczna`}
      >
        <ArrowDownAZ size={12} className="shrink-0 opacity-80" />
        <span className="min-w-0 truncate">{fieldName}</span>
      </button>
    );
  }

  if (sort.mode === "smart") {
    return (
      <button
        type="button"
        onClick={() => onChange({ ...prefs, sort: { mode: "manual" } })}
        className={HEADER_TOOL_ACTIVE}
        title="Priorytet → aktywność → kod. Kliknij: kolejność ręczna"
      >
        <ArrowDownAZ size={12} className="shrink-0 opacity-80" />
        <span className="min-w-0 truncate">Priorytet+</span>
      </button>
    );
  }

  const isCode = sort.mode === "code";
  return (
    <button
      type="button"
      onClick={() => onChange({ ...prefs, sort: { mode: isCode ? "manual" : "smart" } })}
      className={isCode ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE}
      title={
        isCode
          ? "Wg kodu. Kliknij: ręczne + przeciąganie"
          : "Ręczne (przeciąganie). Kliknij: priorytet → aktywność → kod"
      }
    >
      {isCode ? (
        <ArrowDownAZ size={12} className="shrink-0 opacity-80" />
      ) : (
        <GripVertical size={12} className="shrink-0 opacity-70" />
      )}
      <span>{isCode ? "Kod" : "Ręczne"}</span>
    </button>
  );
}

function toggleFilterOption(
  prefs: BoardTopicViewPrefs,
  fieldId: string,
  optionId: string,
): BoardTopicViewPrefs {
  const filters: TopicFieldFilters = { ...prefs.filters };
  const cur = new Set(filters[fieldId] ?? []);
  if (cur.has(optionId)) cur.delete(optionId);
  else cur.add(optionId);
  if (cur.size === 0) delete filters[fieldId];
  else filters[fieldId] = [...cur];
  return { ...prefs, filters };
}

function toggleLocalityFilter(prefs: BoardTopicViewPrefs, locality: string): BoardTopicViewPrefs {
  const cur = new Set(prefs.localities);
  if (cur.has(locality)) cur.delete(locality);
  else cur.add(locality);
  return { ...prefs, localities: [...cur] };
}

function LocalityFilterHeader({
  options,
  prefs,
  onChange,
}: {
  options: string[];
  prefs: BoardTopicViewPrefs;
  onChange: (next: BoardTopicViewPrefs) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const selected = prefs.localities;
  const active = selected.length > 0;
  const panelW = 176;

  useLayoutEffect(() => {
    if (!open || !rootRef.current) {
      setPos(null);
      return;
    }
    const place = () => {
      const r = rootRef.current?.getBoundingClientRect();
      if (!r) return;
      let left = r.left;
      left = Math.max(8, Math.min(left, window.innerWidth - panelW - 8));
      setPos({ top: r.bottom + 4, left });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (options.length === 0) return null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={active ? HEADER_TOOL_ACTIVE : HEADER_TOOL_IDLE}
        title={active ? "Miejscowość · filtr aktywny" : "Filtr: miejscowość"}
        aria-expanded={open}
      >
        <Filter size={11} className={`shrink-0 ${active ? "opacity-100" : "opacity-60"}`} />
        <span className="min-w-0 truncate">Miejsce</span>
        {active ? (
          <span className="rounded bg-accent/20 px-1 text-[9px] tabular-nums leading-none">
            {selected.length}
          </span>
        ) : null}
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            style={{ top: pos.top, left: pos.left, width: panelW }}
            className="fixed z-[80] max-h-48 overflow-y-auto thin-scrollbar rounded-lg border border-line bg-surface-overlay p-1.5 shadow-panel"
          >
            {options.map((loc) => (
              <label
                key={loc}
                className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm text-ink hover:bg-surface-raised"
              >
                <input
                  type="checkbox"
                  checked={selected.includes(loc)}
                  onChange={() => onChange(toggleLocalityFilter(prefs, loc))}
                  className="accent-accent"
                />
                <span className="min-w-0 flex-1 truncate">{loc}</span>
              </label>
            ))}
            {active && (
              <button
                type="button"
                onClick={() => onChange({ ...prefs, localities: [] })}
                className="mt-0.5 w-full rounded-md px-1.5 py-1 text-left text-[11px] text-ink-faint hover:bg-surface-raised hover:text-ink-light"
              >
                Wyczyść
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

function ColumnFilterHeader({
  field,
  prefs,
  onChange,
}: {
  field: BoardField;
  prefs: BoardTopicViewPrefs;
  onChange: (next: BoardTopicViewPrefs) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const canFilter = field.kind === "single" || field.kind === "multi";
  const selected = prefs.filters[field.id] ?? [];
  const active = selected.length > 0;
  const panelW = 176;

  useLayoutEffect(() => {
    if (!open || !rootRef.current) {
      setPos(null);
      return;
    }
    const place = () => {
      const r = rootRef.current?.getBoundingClientRect();
      if (!r) return;
      let left = r.right - panelW;
      left = Math.max(8, Math.min(left, window.innerWidth - panelW - 8));
      setPos({ top: r.bottom + 4, left });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!canFilter) {
    return (
      <span
        className={`${TOPIC_FIELD_COL_CLASS} flex items-center text-left text-[10px] font-medium tracking-wide text-ink-faint`}
        title={field.name}
      >
        <span className="min-w-0 truncate">{field.name}</span>
      </span>
    );
  }

  return (
    <div ref={rootRef} className={`group/col relative ${TOPIC_FIELD_COL_CLASS} overflow-hidden`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={active ? HEADER_COL_LABEL_ACTIVE : HEADER_COL_LABEL}
        title={active ? `${field.name} · filtr aktywny` : `Filtr: ${field.name}`}
        aria-expanded={open}
      >
        <Filter
          size={10}
          className={`shrink-0 transition ${
            active ? "opacity-100" : "opacity-35 group-hover/col:opacity-70"
          }`}
        />
        <span className="min-w-0 flex-1 truncate">{field.name}</span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            style={{ top: pos.top, left: pos.left, width: panelW }}
            className="fixed z-[80] max-h-48 overflow-y-auto thin-scrollbar rounded-lg border border-line bg-surface-overlay p-1.5 shadow-panel"
          >
            {field.options.map((o) => (
              <label
                key={o.id}
                className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm text-ink hover:bg-surface-raised"
              >
                <input
                  type="checkbox"
                  checked={selected.includes(o.id)}
                  onChange={() => onChange(toggleFilterOption(prefs, field.id, o.id))}
                  className="accent-accent"
                />
                {o.color ? (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: o.color }}
                    aria-hidden
                  />
                ) : null}
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
              </label>
            ))}
            {active && (
              <button
                type="button"
                onClick={() => {
                  const filters = { ...prefs.filters };
                  delete filters[field.id];
                  onChange({ ...prefs, filters });
                }}
                className="mt-0.5 w-full rounded-md px-1.5 py-1 text-left text-[11px] text-ink-faint hover:bg-surface-raised hover:text-ink-light"
              >
                Wyczyść
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** Sticky belka: Temat + narzędzia | nagłówki kolumn pól. */
export function TopicColumnsHeader({
  columnFields,
  allFields,
  prefs,
  onChange,
  localityEnabled = false,
  localityOptions = [],
  isOwner = false,
  onSaveAsDefault,
  saveAsDefaultBusy = false,
  saveAsDefaultNotice = null,
}: {
  columnFields: BoardField[];
  allFields: BoardField[];
  prefs: BoardTopicViewPrefs;
  onChange: (next: BoardTopicViewPrefs) => void;
  localityEnabled?: boolean;
  localityOptions?: string[];
  isOwner?: boolean;
  onSaveAsDefault?: () => void;
  saveAsDefaultBusy?: boolean;
  saveAsDefaultNotice?: string | null;
}) {
  return (
    <div
      className="sticky top-0 z-10 mb-1 flex items-center gap-0.5 border-b border-line/50 bg-surface/95 px-0 py-1.5 backdrop-blur-sm"
      role="row"
    >
      <span className={TOPIC_DRAG_GUTTER} aria-hidden />
      <div className="flex min-w-0 flex-1 items-center gap-2 px-1.5">
        <span className={TOPIC_TREE_GUTTER} aria-hidden />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-[11px] font-medium text-ink-light">Temat</span>
          <span className="h-3.5 w-px shrink-0 bg-line/80" aria-hidden />
          <div className="flex min-w-0 flex-wrap items-center gap-0.5">
            <SortModeChip prefs={prefs} fields={allFields} onChange={onChange} />
            {localityEnabled && (
              <LocalityFilterHeader options={localityOptions} prefs={prefs} onChange={onChange} />
            )}
            <BoardTopicViewMenu
              fields={allFields}
              prefs={prefs}
              onChange={onChange}
              localityEnabled={localityEnabled}
              localityOptions={localityOptions}
              isOwner={isOwner}
              onSaveAsDefault={onSaveAsDefault}
              saveAsDefaultBusy={saveAsDefaultBusy}
              saveAsDefaultNotice={saveAsDefaultNotice}
            />
          </div>
        </div>
        {columnFields.length > 0 && (
          <div className="hidden shrink-0 items-center sm:flex">
            {columnFields.map((f) => (
              <ColumnFilterHeader key={f.id} field={f} prefs={prefs} onChange={onChange} />
            ))}
          </div>
        )}
        <span className={TOPIC_ADD_CHILD_SLOT} aria-hidden />
        <span className={TOPIC_TIME_SLOT} aria-hidden />
      </div>
      <span className={TOPIC_PIN_GUTTER} aria-hidden />
    </div>
  );
}

function TopicFieldCell({
  field,
  topic,
  disabled,
}: {
  field: BoardField;
  topic: BoardTopic;
  disabled?: boolean;
}) {
  return (
    <TopicFieldEditor
      field={field}
      topic={topic}
      disabled={disabled}
      className={`${TOPIC_FIELD_COL_CLASS} overflow-hidden`}
      trigger={({ summary, empty, disabled: d, toggle }) => (
        <button
          type="button"
          disabled={d}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
          onMouseDown={(e) => e.stopPropagation()}
          className={`flex w-full min-w-0 items-center overflow-hidden rounded text-left transition hover:bg-surface-raised hover:text-ink disabled:cursor-default disabled:opacity-50 ${
            empty ? "text-ink-faint" : "text-ink-light"
          }`}
          title={`${field.name}: ${summary}`}
        >
          {empty ? (
            <span className="truncate">{summary}</span>
          ) : (
            <FieldValueChips field={field} value={topic.fieldValues[field.id]} compact />
          )}
        </button>
      )}
    />
  );
}

export function TopicRow({
  topic,
  board,
  section,
  now,
  active,
  onOpen,
  columnFields = [],
  draggable: canDrag = false,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  dragging,
  dropTarget,
  depth = 0,
  childCount = 0,
  expanded = true,
  onToggleExpand,
  onAddChild,
  parentLabel,
}: {
  topic: BoardTopic;
  board: Board;
  section: TopicSection;
  now: Date;
  active: boolean;
  onOpen: (topic: BoardTopic) => void;
  columnFields?: BoardField[];
  draggable?: boolean;
  onDragStart?: (topicId: string) => void;
  onDragOver?: (topicId: string) => void;
  onDrop?: (topicId: string) => void;
  onDragEnd?: () => void;
  dragging?: boolean;
  dropTarget?: boolean;
  depth?: 0 | 1;
  childCount?: number;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onAddChild?: () => void;
  /** Gdy podtemat w sekcji odłożone/zamknięte — nazwa rodzica. */
  parentLabel?: string | null;
}) {
  const myUserId = useBoardsStore((s) => s.userId);
  const readAt = useBoardsStore((s) => s.locallyReadAt[topic.id]);
  const retryTopic = useBoardsStore((s) => s.retryTopic);
  const discardLocalTopic = useBoardsStore((s) => s.discardLocalTopic);
  const items = useStore((s) => s.items);
  const actions = useTopicActions(topic);

  const unread = active ? 0 : effectiveUnread(topic, readAt);
  const parentTopic = useBoardsStore((s) => {
    if (!topic.parentId) return null;
    return (s.topicsByBoard[topic.boardId] ?? []).find((t) => t.id === topic.parentId) ?? null;
  });
  const shownCode = displayTopicCode(topic, parentTopic);
  const local = Boolean(topic.sendState);
  const preview = topic.lastComment ? commentPreviewText(topic.lastComment) : "";
  const who = topic.lastComment ? authorLabel(board, topic.lastComment.authorUserId, myUserId) : "";
  const visible = visibleTopicItems(topic.items, items);
  const taskCount = visible.filter((i) => i.itemType === "task").length;
  const eventCount = visible.filter((i) => i.itemType === "event").length;
  const muted = section === "closed" || section === "snoozed";
  const isChild = depth > 0 || Boolean(topic.parentId);
  const showPin = !local && section !== "closed" && !isChild;
  const fieldDisabled = local;
  const canExpand = !isChild && childCount > 0 && Boolean(onToggleExpand);

  const handleDragStart = (e: DragEvent) => {
    if (!canDrag || local) return;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", topic.id);
    onDragStart?.(topic.id);
  };

  return (
    <li
      className={`group relative flex items-stretch gap-0.5 rounded-md transition ${
        active
          ? "bg-accent/10 ring-1 ring-accent/40"
          : dropTarget
            ? "bg-accent/5 ring-1 ring-accent/25"
            : "hover:bg-surface-raised/50"
      } ${dragging ? "opacity-50" : ""}`}
      onDragOver={
        canDrag
          ? (e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              onDragOver?.(topic.id);
            }
          : undefined
      }
      onDrop={
        canDrag
          ? (e) => {
              e.preventDefault();
              onDrop?.(topic.id);
            }
          : undefined
      }
    >
      {canDrag && !local ? (
        <button
          type="button"
          draggable
          onDragStart={handleDragStart}
          onDragEnd={() => onDragEnd?.()}
          className={`${TOPIC_DRAG_GUTTER} flex cursor-grab items-center justify-center self-stretch text-ink-faint opacity-40 transition hover:text-ink hover:opacity-100 active:cursor-grabbing group-hover:opacity-70`}
          aria-label="Przeciągnij, aby zmienić kolejność"
          title="Przeciągnij"
        >
          <GripVertical size={14} />
        </button>
      ) : (
        <span className={TOPIC_DRAG_GUTTER} aria-hidden />
      )}

      <div className="flex min-w-0 flex-1 items-start gap-2 px-1.5 py-1">
        {canExpand ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand?.();
            }}
            className={`mt-0.5 flex h-4 items-center justify-center rounded text-ink-faint transition hover:bg-surface-raised hover:text-ink ${TOPIC_TREE_GUTTER}`}
            aria-expanded={expanded}
            aria-label={expanded ? "Zwiń podtematy" : "Rozwiń podtematy"}
            title={expanded ? "Zwiń" : `Rozwiń (${childCount})`}
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        ) : (
          <span className={`mt-0.5 flex items-center justify-center ${TOPIC_TREE_GUTTER}`}>
            {unread > 0 ? (
              <span className="block h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
            ) : topic.pinnedAt && section === "pinned" ? (
              <Pin size={10} className="text-accent" aria-hidden />
            ) : isChild ? (
              <span className="block h-1 w-1 rounded-full bg-line-strong" aria-hidden />
            ) : null}
          </span>
        )}

        <div className="min-w-0 flex-1">
          <button
            type="button"
            disabled={local && topic.sendState === "pending" && !topic.conversationId}
            onClick={() => onOpen(topic)}
            className={`flex w-full min-w-0 items-baseline gap-1.5 rounded-md text-left disabled:cursor-default ${
              isChild ? TOPIC_CHILD_TITLE_INDENT : ""
            }`}
            aria-current={active ? "true" : undefined}
          >
            {parentLabel ? (
              <span className="shrink-0 truncate text-[11px] text-ink-faint">{parentLabel}</span>
            ) : null}
            {parentLabel ? (
              <span className="shrink-0 text-[11px] text-ink-faint" aria-hidden>
                /
              </span>
            ) : null}
            {shownCode ? (
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-faint">
                {shownCode}
              </span>
            ) : null}
            <span
              className={`min-w-0 truncate text-[13px] leading-snug ${
                unread > 0 ? "font-semibold text-ink" : muted ? "text-ink-light" : "text-ink"
              }`}
            >
              {topic.title}
            </span>
            {topic.locality ? (
              <>
                <span className="shrink-0 text-[13px] leading-snug text-ink-faint" aria-hidden>
                  -
                </span>
                <span
                  className={`min-w-0 flex-1 truncate text-[13px] leading-snug ${
                    unread > 0 ? "font-semibold text-ink" : muted ? "text-ink-light" : "text-ink"
                  }`}
                >
                  {topic.locality}
                </span>
              </>
            ) : (
              <span className="min-w-0 flex-1" aria-hidden />
            )}
          </button>

          <button
            type="button"
            disabled={local && topic.sendState === "pending" && !topic.conversationId}
            onClick={() => onOpen(topic)}
            className={`mt-0.5 flex w-full items-center gap-1.5 text-left text-[11px] leading-snug disabled:cursor-default ${
              unread > 0 && preview ? "font-medium text-ink-light" : "text-ink-faint"
            } ${isChild ? TOPIC_CHILD_TITLE_INDENT : ""}`}
          >
            {topic.sendState === "pending" ? (
              <span className="block truncate">Zapisywanie…</span>
            ) : topic.sendState === "failed" ? (
              <span className="flex items-center gap-1 truncate text-red-400">
                <AlertCircle size={11} />
                {topic.sendError ?? "Nie udało się zapisać tematu."}
              </span>
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate">
                  {section === "snoozed" && topic.snoozedUntil
                    ? `Wróci ${fmt(topic.snoozedUntil, "EEE d MMM")}`
                    : preview
                      ? `${who ? `${who}: ` : ""}${preview}`
                      : "Brak komentarzy"}
                </span>
                {taskCount > 0 && (
                  <span className="flex shrink-0 items-center gap-0.5" title="Powiązane zadania">
                    <CheckSquare size={10} />
                    {taskCount}
                  </span>
                )}
                {eventCount > 0 && (
                  <span className="flex shrink-0 items-center gap-0.5" title="Powiązane wydarzenia">
                    <CalendarClock size={10} />
                    {eventCount}
                  </span>
                )}
                {topic.commentCount > 0 && (
                  <span className="flex shrink-0 items-center gap-0.5" title="Komentarze">
                    <MessageSquare size={10} />
                    {topic.commentCount}
                  </span>
                )}
                {unread > 0 && (
                  <span
                    className="flex h-3.5 min-w-[0.875rem] shrink-0 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-semibold leading-none text-white"
                    aria-label={`${unread} nieprzeczytanych`}
                  >
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
              </>
            )}
          </button>
        </div>

        {columnFields.length > 0 && (
          <div className="mt-0.5 hidden shrink-0 items-center sm:flex">
            {columnFields.map((f) => (
              <TopicFieldCell key={f.id} field={f} topic={topic} disabled={fieldDisabled} />
            ))}
          </div>
        )}

        {!isChild && onAddChild && !local ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onAddChild();
            }}
            className={`${TOPIC_ADD_CHILD_SLOT} mt-0.5 flex h-6 items-center justify-center rounded-md text-ink-faint opacity-0 transition hover:bg-surface-raised hover:text-ink group-hover:opacity-100 focus-visible:opacity-100`}
            aria-label="Dodaj podtemat"
            title="Dodaj podtemat"
          >
            <Plus size={13} />
          </button>
        ) : (
          <span className={`${TOPIC_ADD_CHILD_SLOT} mt-0.5`} aria-hidden />
        )}

        {!local ? (
          <span className={`${TOPIC_TIME_SLOT} mt-0.5`}>{formatTopicTime(topic.lastActivityAt, now)}</span>
        ) : (
          <span className={`${TOPIC_TIME_SLOT} mt-0.5`} aria-hidden />
        )}
      </div>

      {topic.sendState === "failed" ? (
        <div
          className={`${TOPIC_PIN_GUTTER} flex flex-col items-center justify-center gap-0.5 pr-0.5 text-[10px]`}
        >
          <button
            type="button"
            onClick={() => retryTopic(topic.id)}
            className="rounded px-0.5 text-accent transition hover:bg-accent/10"
          >
            Ponów
          </button>
          <button
            type="button"
            onClick={() => discardLocalTopic(topic.id)}
            className="rounded px-0.5 text-ink-faint transition hover:bg-surface-overlay hover:text-ink"
          >
            Usuń
          </button>
        </div>
      ) : showPin ? (
        <button
          type="button"
          onClick={() => void actions.togglePin()}
          className={`${TOPIC_PIN_GUTTER} my-0.5 flex items-center justify-center self-center rounded-md text-ink-faint opacity-0 transition hover:bg-surface-overlay hover:text-ink group-hover:opacity-100 focus-visible:opacity-100`}
          aria-label={topic.pinnedAt ? "Odepnij temat" : "Przypnij temat"}
          title={topic.pinnedAt ? "Odepnij" : "Przypnij"}
        >
          {topic.pinnedAt ? <PinOff size={13} /> : <Pin size={13} />}
        </button>
      ) : (
        <span className={TOPIC_PIN_GUTTER} aria-hidden />
      )}
    </li>
  );
}
