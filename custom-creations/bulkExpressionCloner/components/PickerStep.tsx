/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { React, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import type { Expression, SourceGroup, StickerItem } from "../types";
import { cl, countBySlot, describeCounts, EXTRAS_GROUP_ID, getPreviewUrl, isLottie, itemKey } from "../utils";
import { GuildIcon } from "./GuildIcon";
import { CheckIcon, ChevronIcon, CloseIcon, SearchIcon } from "./icons";

export type PickerTab = "emoji" | "sticker";
type AnimFilter = "all" | "static" | "animated";

type Selection = Map<string, Expression>;

interface VisibleSection {
    group: SourceGroup;
    items: Expression[] | null;
}

interface CellHandlers {
    onMouseDown(item: Expression, e: React.MouseEvent): void;
    onMouseEnter(item: Expression): void;
    onToggle(item: Expression): void;
}

interface CellProps {
    item: Expression;
    selected: boolean;
    handlers: CellHandlers;
}

function CellImpl({ item, selected, handlers }: CellProps) {
    const lottie = isLottie(item);
    const isSticker = item.kind === "sticker";

    return (
        <div
            role="checkbox"
            tabIndex={lottie ? -1 : 0}
            aria-checked={selected}
            aria-disabled={lottie}
            aria-label={item.name}
            className={classes(
                cl("cell"),
                isSticker && cl("cell-sticker"),
                selected && cl("cell-selected"),
                lottie && cl("cell-disabled")
            )}
            onMouseDown={e => handlers.onMouseDown(item, e)}
            onMouseEnter={() => handlers.onMouseEnter(item)}
            // Screen readers click without a mouse press.
            onClick={e => e.detail === 0 && !lottie && handlers.onToggle(item)}
            onKeyDown={e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handlers.onToggle(item);
                }
            }}
        >
            {lottie
                ? <div className={cl("lottie")}>{item.name}</div>
                : <img
                    className={cl("cell-img")}
                    src={getPreviewUrl(item, isSticker ? 160 : 48)}
                    alt={item.name}
                    loading="lazy"
                    draggable={false}
                />
            }
            {selected && <div className={cl("cell-check")}><CheckIcon size={12} /></div>}
        </div>
    );
}

let MemoCell: React.MemoExoticComponent<typeof CellImpl> | undefined;
const getCell = () => MemoCell ??= React.memo(CellImpl);

interface SectionProps {
    section: VisibleSection;
    tab: PickerTab;
    selection: Selection;
    collapsed: boolean;
    handlers: CellHandlers;
    loading: boolean;
    sectionRef(el: HTMLDivElement | null): void;
    onToggleCollapse(id: string): void;
    onSetMany(items: Expression[], selected: boolean): void;
    onLoadStickers(guildId: string): void;
}

function Section({ section, tab, selection, collapsed, handlers, loading, sectionRef, onToggleCollapse, onSetMany, onLoadStickers }: SectionProps) {
    const { group, items } = section;
    const Cell = getCell();
    const selectable = items?.filter(i => !isLottie(i)) ?? [];
    const selectedCount = selectable.reduce((n, i) => n + +selection.has(itemKey(i)), 0);
    const allSelected = selectable.length > 0 && selectedCount === selectable.length;

    return (
        <div className={cl("section")} ref={sectionRef}>
            <div
                className={cl("section-header")}
                role="button"
                tabIndex={0}
                aria-expanded={!collapsed}
                onClick={() => onToggleCollapse(group.id)}
                onKeyDown={e => e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onToggleCollapse(group.id))}
            >
                <GuildIcon guild={group.guild} size={16} />
                <span className={cl("section-name")}>{group.name}</span>
                <ChevronIcon size={16} className={classes(cl("chevron"), collapsed && cl("chevron-collapsed"))} />
                <span className={cl("section-spacer")} />
                {items && (
                    <>
                        <span className={cl("section-count")}>
                            {selectedCount ? `${selectedCount}/${selectable.length}` : selectable.length}
                        </span>
                        <button
                            className={cl("section-action")}
                            disabled={!selectable.length}
                            onClick={e => {
                                e.stopPropagation();
                                onSetMany(selectable, !allSelected);
                            }}
                        >
                            {allSelected ? "Deselect all" : "Select all"}
                        </button>
                    </>
                )}
            </div>

            {!collapsed && (items === null
                ? (
                    <div className={cl("section-empty")}>
                        Stickers for this server haven't been loaded yet.
                        <button className={cl("section-action")} disabled={loading} onClick={() => onLoadStickers(group.id)}>
                            {loading ? "Loading…" : "Load"}
                        </button>
                    </div>
                )
                : (
                    <div className={classes(cl("grid"), tab === "sticker" && cl("grid-stickers"))}>
                        {items.map(item => (
                            <Cell key={item.id} item={item} selected={selection.has(itemKey(item))} handlers={handlers} />
                        ))}
                    </div>
                ))}
        </div>
    );
}

export interface PickerStepProps {
    groups: SourceGroup[];
    loadedStickers: Record<string, StickerItem[]>;
    loadingStickers: ReadonlySet<string>;
    onLoadStickers(guildId: string): void;
    selection: Selection;
    setSelection: React.Dispatch<React.SetStateAction<Selection>>;
    focusGuildId: string | null;
    initialTab: PickerTab;
}

export function PickerStep({ groups, loadedStickers, loadingStickers, onLoadStickers, selection, setSelection, focusGuildId, initialTab }: PickerStepProps) {
    const [tab, setTab] = useState<PickerTab>(initialTab);
    const [query, setQuery] = useState("");
    const [animFilter, setAnimFilter] = useState<AnimFilter>("all");
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
    const [hovered, setHovered] = useState<Expression | null>(null);
    const [activeGroupId, setActiveGroupId] = useState<string | null>(focusGuildId);

    const listRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);
    const sectionEls = useRef(new Map<string, HTMLDivElement>());
    const scrollFrame = useRef(0);

    const selectionRef = useRef(selection);
    selectionRef.current = selection;
    const paintRef = useRef<boolean | null>(null);
    const anchorRef = useRef<string | null>(null);

    const groupNames = useMemo(() => new Map(groups.map(g => [g.id, g.name])), [groups]);

    const sections = useMemo<VisibleSection[]>(() => {
        const q = query.trim().toLowerCase();
        const out: VisibleSection[] = [];

        for (const group of groups) {
            let items: Expression[] | null = tab === "emoji"
                ? group.emojis
                : loadedStickers[group.id] ?? group.stickers;

            if (items === null) {
                if (!q) out.push({ group, items: null });
                continue;
            }

            if (tab === "emoji" && animFilter !== "all") {
                const wantAnimated = animFilter === "animated";
                items = items.filter(i => i.kind === "emoji" && i.animated === wantAnimated);
            }
            if (q) items = items.filter(i => i.name.toLowerCase().includes(q));

            if (items.length) out.push({ group, items });
        }

        return out;
    }, [groups, tab, query, animFilter, loadedStickers]);

    const flatOrder = useMemo(
        () => sections.flatMap(s => s.items && !collapsed.has(s.group.id) ? s.items : []),
        [sections, collapsed]
    );
    const flatRef = useRef(flatOrder);
    flatRef.current = flatOrder;

    const setMany = useCallback((items: Expression[], selected: boolean) => {
        setSelection(prev => {
            let changed = false;
            const next = new Map(prev);

            for (const item of items) {
                if (isLottie(item)) continue;
                const key = itemKey(item);

                if (selected) {
                    if (!next.has(key)) {
                        next.set(key, item);
                        changed = true;
                    }
                } else if (next.delete(key)) {
                    changed = true;
                }
            }

            return changed ? next : prev;
        });
    }, [setSelection]);

    const handlers = useMemo<CellHandlers>(() => ({
        onMouseDown(item, e) {
            if (e.button !== 0 || isLottie(item)) return;
            e.preventDefault();

            const key = itemKey(item);
            const anchor = anchorRef.current;

            if (e.shiftKey && anchor && anchor !== key) {
                const order = flatRef.current;
                const a = order.findIndex(i => itemKey(i) === anchor);
                const b = order.findIndex(i => itemKey(i) === key);
                if (a !== -1 && b !== -1) {
                    const [lo, hi] = a < b ? [a, b] : [b, a];
                    setMany(order.slice(lo, hi + 1), selectionRef.current.has(anchor));
                    return;
                }
            }

            const willSelect = !selectionRef.current.has(key);
            paintRef.current = willSelect;
            anchorRef.current = key;
            setMany([item], willSelect);
        },
        onMouseEnter(item) {
            setHovered(item);
            if (paintRef.current !== null) setMany([item], paintRef.current);
        },
        onToggle(item) {
            const key = itemKey(item);
            anchorRef.current = key;
            setMany([item], !selectionRef.current.has(key));
        }
    }), [setMany]);

    useEffect(() => {
        const stopPaint = () => { paintRef.current = null; };
        window.addEventListener("mouseup", stopPaint);
        window.addEventListener("blur", stopPaint);
        return () => {
            window.removeEventListener("mouseup", stopPaint);
            window.removeEventListener("blur", stopPaint);
            cancelAnimationFrame(scrollFrame.current);
        };
    }, []);

    const scrollToGroup = useCallback((id: string) => {
        const list = listRef.current;
        const el = sectionEls.current.get(id);
        if (!list || !el) return;

        list.scrollTop = el.offsetTop;
        setActiveGroupId(id);
    }, []);

    useLayoutEffect(() => {
        const target = activeGroupId ?? focusGuildId;
        if (target && sectionEls.current.has(target)) scrollToGroup(target);
        else if (listRef.current) listRef.current.scrollTop = 0;
    }, [tab]);

    useEffect(() => {
        searchRef.current?.focus();
    }, []);

    const onListScroll = useCallback(() => {
        cancelAnimationFrame(scrollFrame.current);
        scrollFrame.current = requestAnimationFrame(() => {
            const list = listRef.current;
            if (!list) return;

            const top = list.scrollTop + 8;
            let current: string | null = null;
            for (const { group } of sections) {
                const el = sectionEls.current.get(group.id);
                if (!el) continue;
                if (el.offsetTop > top) break;
                current = group.id;
            }
            setActiveGroupId(current ?? sections[0]?.group.id ?? null);
        });
    }, [sections]);

    const toggleCollapse = useCallback((id: string) => {
        setCollapsed(prev => {
            const next = new Set(prev);
            if (!next.delete(id)) next.add(id);
            return next;
        });
    }, []);

    const sectionRefFor = (id: string) => (el: HTMLDivElement | null) => {
        if (el) sectionEls.current.set(id, el);
        else sectionEls.current.delete(id);
    };

    const tabCounts = useMemo(() => {
        let emoji = 0, sticker = 0;
        for (const item of selection.values()) item.kind === "emoji" ? emoji++ : sticker++;
        return { emoji, sticker };
    }, [selection]);

    const railCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const item of selection.values()) {
            if (item.kind !== tab) continue;
            const id = item.sourceGuildId && groupNames.has(item.sourceGuildId) ? item.sourceGuildId : EXTRAS_GROUP_ID;
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
        return counts;
    }, [selection, tab, groupNames]);

    const visibleSelectable = useMemo(() => flatOrder.filter(i => !isLottie(i)), [flatOrder]);
    const allVisibleSelected = visibleSelectable.length > 0 && visibleSelectable.every(i => selection.has(itemKey(i)));

    const sourceName = (item: Expression) =>
        (item.sourceGuildId && groupNames.get(item.sourceGuildId)) || "a server you're not in";

    return (
        <div className={cl("picker")}>
            <div className={cl("picker-header")}>
                <div className={cl("tabs")} role="tablist">
                    {(["emoji", "sticker"] as const).map(t => (
                        <button
                            key={t}
                            role="tab"
                            aria-selected={tab === t}
                            className={classes(cl("tab"), tab === t && cl("tab-active"))}
                            onClick={() => setTab(t)}
                        >
                            {t === "emoji" ? "Emoji" : "Stickers"}
                            {tabCounts[t] > 0 && <span className={cl("tab-badge")}>{tabCounts[t]}</span>}
                        </button>
                    ))}
                </div>

                <div className={cl("search-row")}>
                    <div className={cl("search")}>
                        <input
                            ref={searchRef}
                            className={cl("search-input")}
                            placeholder={tab === "emoji" ? "Find the perfect emoji" : "Find the perfect sticker"}
                            value={query}
                            onChange={e => setQuery(e.currentTarget.value)}
                            onKeyDown={e => {
                                if (e.key === "Escape" && query) {
                                    e.stopPropagation();
                                    setQuery("");
                                }
                            }}
                        />
                        {query
                            ? <button className={cl("search-clear")} aria-label="Clear search" onClick={() => setQuery("")}><CloseIcon size={16} /></button>
                            : <SearchIcon size={18} className={cl("search-icon")} />}
                    </div>

                    {tab === "emoji" && (
                        <div className={cl("segmented")}>
                            {(["all", "static", "animated"] as const).map(f => (
                                <button
                                    key={f}
                                    className={classes(cl("segment"), animFilter === f && cl("segment-active"))}
                                    onClick={() => setAnimFilter(f)}
                                >
                                    {f === "all" ? "All" : f === "static" ? "Static" : "Animated"}
                                </button>
                            ))}
                        </div>
                    )}

                    <Button
                        size="small"
                        variant="secondary"
                        disabled={!visibleSelectable.length}
                        onClick={() => setMany(visibleSelectable, !allVisibleSelected)}
                    >
                        {allVisibleSelected ? "Deselect shown" : "Select shown"}
                    </Button>
                </div>
            </div>

            <div className={cl("picker-body")}>
                <nav className={cl("rail")} aria-label="Servers">
                    {sections.map(({ group }) => {
                        const count = railCounts.get(group.id) ?? 0;
                        return (
                            <button
                                key={group.id}
                                className={classes(cl("rail-item"), activeGroupId === group.id && cl("rail-item-active"))}
                                title={group.name}
                                aria-label={group.name}
                                onClick={() => scrollToGroup(group.id)}
                            >
                                <GuildIcon guild={group.guild} size={32} />
                                {count > 0 && <span className={cl("rail-badge")}>{count > 99 ? "99+" : count}</span>}
                            </button>
                        );
                    })}
                </nav>

                <div className={cl("list")} ref={listRef} onScroll={onListScroll} onMouseLeave={() => setHovered(null)}>
                    {sections.length === 0 && (
                        <div className={cl("empty")}>
                            {query ? `No ${tab === "emoji" ? "emojis" : "stickers"} match "${query}"` : `None of your servers have ${tab === "emoji" ? "emojis" : "stickers"}`}
                        </div>
                    )}
                    {sections.map(section => (
                        <Section
                            key={section.group.id}
                            section={section}
                            tab={tab}
                            selection={selection}
                            collapsed={collapsed.has(section.group.id)}
                            handlers={handlers}
                            loading={loadingStickers.has(section.group.id)}
                            sectionRef={sectionRefFor(section.group.id)}
                            onToggleCollapse={toggleCollapse}
                            onSetMany={setMany}
                            onLoadStickers={onLoadStickers}
                        />
                    ))}
                </div>
            </div>

            <div className={cl("inspector")}>
                {hovered
                    ? (
                        <>
                            {isLottie(hovered)
                                ? <div className={classes(cl("inspector-img"), cl("lottie"))}>JSON</div>
                                : <img className={cl("inspector-img")} src={getPreviewUrl(hovered, 64)} alt="" />}
                            <div className={cl("inspector-text")}>
                                <div className={cl("inspector-name")}>{hovered.kind === "emoji" ? `:${hovered.name}:` : hovered.name}</div>
                                <div className={cl("inspector-sub")}>
                                    {isLottie(hovered) ? "Lottie stickers can't be uploaded by users" : `from ${sourceName(hovered)}`}
                                </div>
                            </div>
                        </>
                    )
                    : <div className={cl("inspector-hint")}>Click or drag to select · Shift-click selects a range</div>}

                <span className={cl("section-spacer")} />
                <span className={cl("inspector-count")}>
                    {selection.size ? `${describeCounts(countBySlot(selection.values()))} selected` : "Nothing selected"}
                </span>
                <Button size="small" variant="secondary" disabled={!selection.size} onClick={() => setSelection(new Map())}>
                    Clear
                </Button>
            </div>
        </div>
    );
}
