/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { hasGuildFeature } from "@utils/discord";
import type { CustomEmoji, Guild } from "@vencord/discord-types";
import { StickerFormatType } from "@vencord/discord-types/enums";
import { EmojiStore, GuildStore, IconUtils, PermissionsBits, PermissionStore, SortedGuildStore, StickersStore, UserStore } from "@webpack/common";

import type { EmojiItem, Expression, ExpressionKind, GuildSlots, SlotCounts, SlotKind, SourceGroup, StickerItem } from "./types";

export const cl = classNameFactory("vc-bec-");

export const EXTRAS_GROUP_ID = "__bec_extras";

export const MAX_EMOJI_BYTES = 256 * 1024;
export const MAX_STICKER_BYTES = 512 * 1024;

export const NEW_GUILD_SLOTS: SlotCounts = { static: 50, animated: 50, sticker: 5 };

const StickerExtMap: Partial<Record<StickerFormatType, string>> = {
    [StickerFormatType.PNG]: "png",
    [StickerFormatType.APNG]: "png",
    [StickerFormatType.LOTTIE]: "json",
    [StickerFormatType.GIF]: "gif"
};

const StickerTierSlots: Record<number, number> = { 0: 5, 1: 15, 2: 30, 3: 60 };

export const itemKey = (item: Expression) => `${item.kind}:${item.id}`;

export function slotKindOf(item: Expression): SlotKind {
    if (item.kind === "sticker") return "sticker";
    return item.animated ? "animated" : "static";
}

export const isLottie = (item: Expression) =>
    item.kind === "sticker" && item.formatType === StickerFormatType.LOTTIE;

export function emptyCounts(): SlotCounts {
    return { static: 0, animated: 0, sticker: 0 };
}

export function countBySlot(items: Iterable<Expression>): SlotCounts {
    const counts = emptyCounts();
    for (const item of items) counts[slotKindOf(item)]++;
    return counts;
}

function mediaProxyBase() {
    const ep = window.GLOBAL_ENV.MEDIA_PROXY_ENDPOINT;
    return ep.startsWith("//") ? location.protocol + ep : ep;
}

export function getPreviewUrl(item: Expression, size: number) {
    if (item.kind === "emoji")
        return `https://${window.GLOBAL_ENV.CDN_HOST}/emojis/${item.id}.webp?size=${size}&animated=${item.animated}`;

    return `${mediaProxyBase()}/stickers/${item.id}.${StickerExtMap[item.formatType] ?? "png"}?size=${size}`;
}

export function getSourceUrl(item: Expression, size: number) {
    if (item.kind === "emoji")
        return `https://${window.GLOBAL_ENV.CDN_HOST}/emojis/${item.id}.webp?size=${size}&lossless=true&animated=${item.animated}`;

    return `${mediaProxyBase()}/stickers/${item.id}.${StickerExtMap[item.formatType] ?? "png"}?size=${size}&lossless=true&animated=true`;
}

export function sanitizeEmojiName(raw: string) {
    let name = raw.split("~")[0].replace(/[^A-Za-z0-9_]/g, "_").slice(0, 32);
    if (!/[A-Za-z0-9]/.test(name)) name = "emoji";
    while (name.length < 2) name += "_";
    return name;
}

export function sanitizeStickerName(raw: string) {
    let name = raw.trim().slice(0, 30);
    while (name.length < 2) name += "_";
    return name;
}

export function sanitizeStickerDescription(raw: string | null | undefined) {
    const desc = (raw ?? "").trim().slice(0, 100);
    return desc.length >= 2 ? desc : "";
}

export function sanitizeStickerTags(raw: string | null | undefined, fallback: string) {
    const tags = (raw ?? "").trim().slice(0, 200);
    return tags || fallback.slice(0, 200);
}

export function sanitizeServerName(raw: string) {
    return raw.trim().slice(0, 100);
}

export function uploadNameOf(item: Expression) {
    return item.kind === "emoji" ? sanitizeEmojiName(item.name) : sanitizeStickerName(item.name);
}

export function getMaxEmojiSlots(guild: Guild) {
    return Math.max(
        hasGuildFeature(guild, "MORE_EMOJI" as any) ? 200 : 50,
        50 + (guild.premiumFeatures?.additionalEmojiSlots ?? 0)
    );
}

export function getMaxStickerSlots(guild: Guild) {
    if (hasGuildFeature(guild, "MORE_STICKERS" as any) && guild.premiumTier === 3)
        return 120;

    return StickerTierSlots[guild.premiumTier] ?? StickerTierSlots[0];
}

export function getGuildSlots(guild: Guild): GuildSlots {
    let staticUsed = 0, animatedUsed = 0;
    for (const emoji of EmojiStore.getGuildEmoji(guild.id) ?? []) {
        if (emoji.managed) continue;
        if (emoji.animated) animatedUsed++;
        else staticUsed++;
    }

    const emojiMax = getMaxEmojiSlots(guild);
    return {
        static: { used: staticUsed, max: emojiMax },
        animated: { used: animatedUsed, max: emojiMax },
        sticker: { used: StickersStore.getStickersByGuildId(guild.id)?.length ?? 0, max: getMaxStickerSlots(guild) }
    };
}

export function freeSlots(slots: GuildSlots): SlotCounts {
    return {
        static: Math.max(0, slots.static.max - slots.static.used),
        animated: Math.max(0, slots.animated.max - slots.animated.used),
        sticker: Math.max(0, slots.sticker.max - slots.sticker.used)
    };
}

export function canCreateExpressions(guild: Guild) {
    if (guild.ownerId === UserStore.getCurrentUser()?.id) return true;

    const perms = PermissionStore.getGuildPermissions({ id: guild.id } as Guild);
    return (perms & PermissionsBits.CREATE_GUILD_EXPRESSIONS) === PermissionsBits.CREATE_GUILD_EXPRESSIONS;
}

export function getOrderedGuilds(): Guild[] {
    const all = GuildStore.getGuilds();
    const seen = new Set<string>();
    const out: Guild[] = [];

    for (const id of SortedGuildStore.getFlattenedGuildIds?.() ?? []) {
        const guild = all[id];
        if (guild && !seen.has(id)) {
            seen.add(id);
            out.push(guild);
        }
    }

    for (const guild of Object.values(all)) {
        if (!seen.has(guild.id)) out.push(guild);
    }

    return out;
}

export function getEligibleDestinations() {
    return getOrderedGuilds().filter(canCreateExpressions);
}

export function emojiToItem(emoji: CustomEmoji): EmojiItem {
    return {
        kind: "emoji",
        id: emoji.id,
        name: emoji.name,
        animated: !!emoji.animated,
        sourceGuildId: emoji.guildId ?? null
    };
}

export function stickerToItem(sticker: any, fallbackGuildId: string | null = null): StickerItem {
    return {
        kind: "sticker",
        id: sticker.id,
        name: sticker.name,
        description: sticker.description ?? "",
        tags: sticker.tags ?? "",
        formatType: sticker.format_type,
        sourceGuildId: sticker.guild_id ?? fallbackGuildId
    };
}

export function getGuildEmojiItems(guildId: string): EmojiItem[] {
    return (EmojiStore.getGuildEmoji(guildId) ?? []).map(emojiToItem);
}

export function getGuildStickerItems(guildId: string): StickerItem[] | null {
    const stickers = StickersStore.getStickersByGuildId(guildId);
    return stickers ? stickers.map(s => stickerToItem(s, guildId)) : null;
}

export function buildSourceGroups(extras: Expression[]): SourceGroup[] {
    const groups: SourceGroup[] = [];
    const known = new Set<string>();

    for (const guild of getOrderedGuilds()) {
        const emojis = getGuildEmojiItems(guild.id);
        const stickers = getGuildStickerItems(guild.id);
        for (const e of emojis) known.add(itemKey(e));
        for (const s of stickers ?? []) known.add(itemKey(s));

        groups.push({ id: guild.id, name: guild.name, guild, emojis, stickers });
    }

    const orphans = extras.filter(e => !known.has(itemKey(e)));
    if (orphans.length) {
        groups.unshift({
            id: EXTRAS_GROUP_ID,
            name: "Other Servers",
            guild: null,
            emojis: orphans.filter((e): e is EmojiItem => e.kind === "emoji"),
            stickers: orphans.filter((e): e is StickerItem => e.kind === "sticker")
        });
    }

    return groups;
}

export function getExistingNames(guildId: string): Record<ExpressionKind, Set<string>> {
    return {
        emoji: new Set((EmojiStore.getGuildEmoji(guildId) ?? []).map(e => e.name.toLowerCase())),
        sticker: new Set((StickersStore.getStickersByGuildId(guildId) ?? []).map(s => s.name.toLowerCase()))
    };
}

export function getGuildIconUrl(guild: Guild, size: number) {
    if (!guild.icon) return null;
    return IconUtils.getGuildIconURL({ id: guild.id, icon: guild.icon, canAnimate: false, size });
}

function colorAlpha(color: string) {
    if (!color || color === "transparent") return 0;

    const parse = (a: string) => a.endsWith("%") ? parseFloat(a) / 100 : parseFloat(a);

    const slash = color.match(/\/\s*([\d.]+%?)\s*\)\s*$/);
    if (slash) return parse(slash[1]);

    const legacy = color.match(/^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*([\d.]+%?)\s*\)$/);
    if (legacy) return parse(legacy[1]);

    return 1;
}

export function isBehindGlass(el: HTMLElement) {
    for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
        const style = getComputedStyle(node);

        if (style.backdropFilter && style.backdropFilter !== "none") return true;
        if (style.backgroundImage && style.backgroundImage !== "none") return true;

        const alpha = colorAlpha(style.backgroundColor);
        if (alpha > 0.02) return alpha < 0.9;
    }

    return true;
}

export function formatDuration(ms: number) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return `${h}h ${m}m ${s}s`;
    if (m) return `${m}m ${s}s`;
    return `${s}s`;
}

export function describeCounts(counts: SlotCounts) {
    const parts: string[] = [];
    if (counts.static) parts.push(`${counts.static} static`);
    if (counts.animated) parts.push(`${counts.animated} animated`);
    if (counts.sticker) parts.push(`${counts.sticker} sticker${counts.sticker === 1 ? "" : "s"}`);
    return parts.join(", ") || "nothing";
}
