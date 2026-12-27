/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { Guild } from "@vencord/discord-types";
import type { StickerFormatType } from "@vencord/discord-types/enums";

export interface EmojiItem {
    kind: "emoji";
    id: string;
    name: string;
    animated: boolean;
    sourceGuildId: string | null;
}

export interface StickerItem {
    kind: "sticker";
    id: string;
    name: string;
    description: string;
    tags: string;
    formatType: StickerFormatType;
    sourceGuildId: string | null;
}

export type Expression = EmojiItem | StickerItem;
export type ExpressionKind = Expression["kind"];

export type SlotKind = "static" | "animated" | "sticker";
export type SlotCounts = Record<SlotKind, number>;

export interface SlotUsage {
    used: number;
    max: number;
}

export type GuildSlots = Record<SlotKind, SlotUsage>;

export interface SourceGroup {
    id: string;
    name: string;
    guild: Guild | null;
    emojis: EmojiItem[];
    stickers: StickerItem[] | null;
}

export type DestinationChoice =
    | { mode: "existing"; guildId: string; }
    | { mode: "create"; name: string; };

export interface CloneOptions {
    skipDuplicates: boolean;
    overflow: boolean;
    overflowBaseName: string;
    maxOverflowServers: number;
    delayMs: number;
}

export type LogStatus = "success" | "skipped" | "failed" | "info";

export interface LogEntry {
    id: number;
    status: LogStatus;
    message: string;
    item: Expression | null;
    at: number;
}

export type JobStatus = "running" | "done" | "cancelled" | "error";

export interface JobDestination {
    id: string;
    name: string;
    created: boolean;
}

export interface JobState {
    status: JobStatus;
    total: number;
    processed: number;
    succeeded: number;
    skipped: number;
    failed: number;
    current: Expression | null;
    waitingUntil: number | null;
    destinations: JobDestination[];
    log: LogEntry[];
    startedAt: number;
    finishedAt: number | null;
    fatal: string | null;
}
