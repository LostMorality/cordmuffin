/*
 * cordmuffin, based in part on Vencord's EmoteCloner
 * Copyright (c) 2023 Vendicated and contributors
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { FluxDispatcher, RestAPI, StickersStore, UserStore } from "@webpack/common";

import type { EmojiItem, Expression, StickerItem } from "./types";
import { getSourceUrl, MAX_EMOJI_BYTES, MAX_STICKER_BYTES, sanitizeStickerDescription, sanitizeStickerTags, stickerToItem } from "./utils";

export const logger = new Logger("BulkExpressionCloner");

export const ErrorCodes = {
    MAX_GUILDS: 30001,
    MAX_EMOJIS: 30008,
    MAX_ANIMATED_EMOJIS: 30018,
    MAX_STICKERS: 30039,
    MISSING_ACCESS: 50001,
    MISSING_PERMISSIONS: 50013
} as const;

export class AbortedError extends Error {
    constructor() {
        super("Aborted");
        this.name = "AbortError";
    }
}

export const isAbortError = (e: unknown) => (e as any)?.name === "AbortError";

export function sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new AbortedError());

        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, Math.max(0, ms));

        function onAbort() {
            clearTimeout(timer);
            reject(new AbortedError());
        }

        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export interface HttpErrorInfo {
    status?: number;
    code?: number;
    message: string;
    retryAfter?: number;
    captcha: boolean;
}

function firstFieldError(errors: any, path: string[] = []): string | undefined {
    if (!errors || typeof errors !== "object") return;

    const own = errors._errors?.[0]?.message;
    if (typeof own === "string") return path.length ? `${path.join(".")}: ${own}` : own;

    for (const [key, value] of Object.entries(errors)) {
        if (key === "_errors") continue;
        const found = firstFieldError(value, [...path, key]);
        if (found) return found;
    }
}

export function parseHttpError(e: any): HttpErrorInfo {
    let body = e?.body;
    if (!body && typeof e?.text === "string") {
        try { body = JSON.parse(e.text); } catch { }
    }

    const captcha = body?.captcha_key != null || body?.captcha_sitekey != null;
    const message = captcha
        ? "Discord asked for a captcha. Do this step manually in the client, then retry"
        : firstFieldError(body?.errors) ?? body?.message ?? (e instanceof Error ? e.message : undefined) ?? "Unknown error";

    return {
        status: typeof e?.status === "number" ? e.status : undefined,
        code: typeof body?.code === "number" ? body.code : undefined,
        retryAfter: typeof body?.retry_after === "number" ? body.retry_after : undefined,
        message,
        captcha
    };
}

export async function withRateLimit<T>(
    fn: () => Promise<T>,
    signal: AbortSignal,
    onWait: (until: number | null) => void,
    maxRetries = 20
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        if (signal.aborted) throw new AbortedError();

        try {
            return await fn();
        } catch (e) {
            if (isAbortError(e)) throw e;

            const info = parseHttpError(e);
            if (info.status !== 429 || attempt >= maxRetries) throw e;

            const until = Date.now() + Math.ceil((info.retryAfter ?? 5) * 1000) + 250;
            logger.info(`Rate limited, waiting ${Math.round((until - Date.now()) / 1000)}s`);
            onWait(until);
            try {
                await sleep(until - Date.now(), signal);
            } finally {
                onWait(null);
            }
        }
    }
}

export async function fetchExpressionBlob(item: Expression, signal?: AbortSignal) {
    const maxBytes = item.kind === "sticker" ? MAX_STICKER_BYTES : MAX_EMOJI_BYTES;

    for (let size = 4096; size >= 16; size /= 2) {
        const res = await fetch(getSourceUrl(item, size), { signal });
        if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);

        const blob = await res.blob();
        if (blob.size <= maxBytes) return blob;
    }

    throw new Error(`Too large to fit in ${maxBytes / 1024} KB at any size`);
}

export function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
        reader.readAsDataURL(blob);
    });
}

export interface EmojiPayload {
    name: string;
    image: string;
}

export async function prepareEmoji(item: EmojiItem, name: string, signal: AbortSignal): Promise<EmojiPayload> {
    const blob = await fetchExpressionBlob(item, signal);
    return { name, image: await blobToDataUrl(blob) };
}

export async function postEmoji(guildId: string, payload: EmojiPayload) {
    const { body } = await RestAPI.post({
        url: `/guilds/${guildId}/emojis`,
        body: { name: payload.name, image: payload.image, roles: [] }
    });
    return body;
}

export async function prepareSticker(item: StickerItem, name: string, signal: AbortSignal) {
    const blob = await fetchExpressionBlob(item, signal);
    const form = new FormData();
    form.append("name", name);
    form.append("tags", sanitizeStickerTags(item.tags, name));
    form.append("description", sanitizeStickerDescription(item.description));
    form.append("file", blob);
    return form;
}

export async function postSticker(guildId: string, form: FormData) {
    const { body } = await RestAPI.post({
        url: `/guilds/${guildId}/stickers`,
        body: form
    });

    FluxDispatcher.dispatch({
        type: "GUILD_STICKERS_CREATE_SUCCESS",
        guildId,
        sticker: { ...body, user: UserStore.getCurrentUser() }
    });

    return body;
}

export async function createGuild(name: string): Promise<{ id: string; name: string; }> {
    const { body } = await RestAPI.post({
        url: "/guilds",
        body: { name, icon: null, channels: [], system_channel_id: null }
    });

    if (!body?.id) throw new Error("Discord didn't return the new server");
    return { id: body.id, name: body.name ?? name };
}

export async function fetchGuildStickers(guildId: string): Promise<StickerItem[]> {
    const { body } = await RestAPI.get({ url: `/guilds/${guildId}/stickers` });
    return (Array.isArray(body) ? body : []).map(s => stickerToItem(s, guildId));
}

export async function fetchSticker(id: string) {
    const cached = StickersStore.getStickerById(id);
    if (cached) return cached;

    const { body } = await RestAPI.get({ url: `/stickers/${id}` });
    FluxDispatcher.dispatch({ type: "STICKER_FETCH_SUCCESS", sticker: body });
    return body;
}
