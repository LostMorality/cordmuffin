/*
 * cordmuffin, based in part on Vencord's EmoteCloner
 * Copyright (c) 2023 Vendicated and contributors
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import definePlugin from "@utils/types";
import type { Guild, Message } from "@vencord/discord-types";
import { EmojiStore, GuildStore, Menu, showToast } from "@webpack/common";

import { fetchSticker, logger } from "./api";
import { openClonerModal, openProgressModal } from "./components/ClonerModal";
import { cancelActiveJob, getActiveJob, getRunningJob } from "./job";
import { settings } from "./settings";
import type { EmojiItem, Expression } from "./types";
import { emojiToItem, isLottie, stickerToItem } from "./utils";

function isAnimatedUrl(url: string | undefined) {
    if (!url) return false;
    try {
        const u = new URL(url, location.href);
        return u.pathname.endsWith(".gif") || u.searchParams.get("animated") === "true";
    } catch {
        return false;
    }
}

function resolveEmoji(id: string, fallbackName: string | null, animatedHint: boolean): EmojiItem | null {
    const known = EmojiStore.getCustomEmojiById(id);
    if (known) return emojiToItem(known);
    if (!fallbackName) return null;

    return { kind: "emoji", id, name: fallbackName, animated: animatedHint, sourceGuildId: null };
}

function resolveEmojiNameFromMessage(id: string, message: Message | undefined) {
    if (!message) return null;

    const reaction = message.reactions?.find(r => r.emoji.id === id);
    if (reaction?.emoji.name) return reaction.emoji.name;

    const match = message.content?.match(RegExp(`<a?:(\\w+)(?:~\\d+)?:${id}>|https://cdn\\.discordapp\\.com/emojis/${id}\\.[\\w?&=%]*`));
    if (!match) return null;

    return match[1] ?? URL.parse(match[0])?.searchParams.get("name") ?? "cloned_emoji";
}

async function resolveSticker(id: string): Promise<Expression | null> {
    try {
        const sticker = stickerToItem(await fetchSticker(id));
        return isLottie(sticker) ? null : sticker;
    } catch (e) {
        logger.error("Failed to fetch sticker", id, e);
        return null;
    }
}

function buildItemMenu(label: string, resolve: () => Promise<Expression | null> | Expression | null, sourceGuildId: string | null) {
    const source = sourceGuildId ? GuildStore.getGuild(sourceGuildId) : null;

    return (
        <Menu.MenuItem id="vc-bec-item" key="vc-bec-item" label="Bulk Clone">
            <Menu.MenuItem
                id="vc-bec-item-clone"
                label={`Clone ${label}…`}
                action={async () => {
                    const item = await resolve();
                    if (!item) return showToast({ text: "Couldn't load that sticker. It may have been deleted.", variant: "critical" });
                    openClonerModal({ preselect: [item], extras: [item], step: "destination" });
                }}
            />
            <Menu.MenuItem
                id="vc-bec-item-pick"
                label={source ? `Pick more from ${source.name}…` : "Pick more expressions…"}
                action={async () => {
                    const item = await resolve();
                    openClonerModal({
                        focusGuildId: item?.sourceGuildId ?? sourceGuildId,
                        preselect: item ? [item] : [],
                        extras: item ? [item] : [],
                        tab: item?.kind ?? "emoji"
                    });
                }}
            />
        </Menu.MenuItem>
    );
}

const guildContextPatch: NavContextMenuPatchCallback = (children, { guild }: { guild?: Guild; }) => {
    if (!guild) return;

    const running = getRunningJob();
    const lastJob = getActiveJob();

    const item = (
        <Menu.MenuItem id="vc-bec-guild" key="vc-bec-guild" label="Clone Expressions">
            <Menu.MenuItem
                id="vc-bec-guild-pick"
                label="Pick Emojis & Stickers…"
                action={() => openClonerModal({ focusGuildId: guild.id })}
            />
            <Menu.MenuItem
                id="vc-bec-guild-all"
                label="Clone Everything…"
                action={() => openClonerModal({ selectAllFromGuildId: guild.id, step: "destination" })}
            />
            {lastJob && (
                <Menu.MenuItem
                    id="vc-bec-guild-progress"
                    label={running ? "View Clone Progress" : "View Last Clone"}
                    action={openProgressModal}
                />
            )}
            {running && (
                <Menu.MenuItem
                    id="vc-bec-guild-cancel"
                    label="Cancel Running Clone"
                    color="danger"
                    action={cancelActiveJob}
                />
            )}
        </Menu.MenuItem>
    );

    const group = findGroupChildrenByChildId("privacy", children);
    if (group) group.push(item);
    else children.push(item);
};

const messageContextPatch: NavContextMenuPatchCallback = (children, props: {
    favoriteableId?: string;
    favoriteableType?: string;
    itemHref?: string;
    itemSrc?: string;
    message?: Message;
}) => {
    const { favoriteableId: id, favoriteableType, itemHref, itemSrc, message } = props ?? {};
    if (!id) return;

    let menuItem: React.ReactElement | null = null;

    if (favoriteableType === "emoji") {
        const emoji = resolveEmoji(id, resolveEmojiNameFromMessage(id, message), isAnimatedUrl(itemHref ?? itemSrc));
        if (!emoji) return;
        menuItem = buildItemMenu("Emoji", () => emoji, emoji.sourceGuildId);
    } else if (favoriteableType === "sticker") {
        const stickerItem = message?.stickerItems?.find(s => s.id === id);
        if (stickerItem?.format_type === 3) return;
        menuItem = buildItemMenu("Sticker", () => resolveSticker(id), (stickerItem as any)?.guild_id ?? null);
    }

    if (menuItem) {
        const group = findGroupChildrenByChildId("copy-link", children);
        if (group) group.push(menuItem);
        else children.push(menuItem);
    }
};

const expressionPickerPatch: NavContextMenuPatchCallback = (children, props: { target?: HTMLElement; }) => {
    const { id, name, type } = props?.target?.dataset ?? {};
    if (!id) return;

    if (type === "emoji" && name) {
        const img = props.target!.firstChild as HTMLImageElement | null;
        const emoji = resolveEmoji(id, name, isAnimatedUrl(img?.src));
        if (emoji) children.push(buildItemMenu("Emoji", () => emoji, emoji.sourceGuildId));
    } else if (type === "sticker" && !props.target!.className?.includes?.("lottieCanvas")) {
        children.push(buildItemMenu("Sticker", () => resolveSticker(id), null));
    }
};

export default definePlugin({
    name: "BulkExpressionCloner",
    description: "Clone emojis & stickers in bulk with a picker-style menu. Send them to any server you manage, or let it create servers for you.",
    tags: ["Emotes", "Servers"],
    searchTerms: ["EmoteCloner", "ExpressionCloner", "StickerCloner", "EmojiCloner", "Bulk"],
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    settings,

    contextMenus: {
        "guild-context": guildContextPatch,
        "guild-header-popout": guildContextPatch,
        "message": messageContextPatch,
        "expression-picker": expressionPickerPatch
    },

    flux: {
        LOGOUT: cancelActiveJob
    },

    stop() {
        cancelActiveJob();
    }
});
