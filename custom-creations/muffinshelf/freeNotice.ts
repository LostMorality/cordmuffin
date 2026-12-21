/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { onceReady } from "@webpack";
import { Alerts, React } from "@webpack/common";

// People sell these plugins to others and then hand over a link to the free repo. Tell every user once that cordmuffin
// is free, who makes it and where the real copy lives. Several cordmuffin plugins ship this same file; the shared key
// and the global flag make sure only one of them ever shows it.
const SEEN_KEY = "cordmuffin-free-notice-v1";
const GLOBAL_FLAG = Symbol.for("cordmuffin.freeNotice");
const REPO = "https://github.com/LostMorality/cordmuffin";
const AUTHOR = "nolifepops";

function openRepo() {
    if (VencordNative?.native?.openExternal) void VencordNative.native.openExternal(REPO);
    else window.open(REPO, "_blank", "noopener");
}

function body() {
    const p = (style: React.CSSProperties, ...children: React.ReactNode[]) =>
        React.createElement("p", { style: { margin: "0 0 10px", ...style } }, ...children);
    const b = (text: string) => React.createElement("strong", null, text);
    return React.createElement(
        "div",
        { style: { lineHeight: 1.45 } },
        p({}, "Every cordmuffin plugin is made by ", b(AUTHOR), " on Discord and is free to download from the official GitHub page."),
        p({}, b("If someone charged you for it, you paid for something that is free."), " It wasn't sold by its author, so ask the seller, your bank or your payment app for your money back."),
        p({ margin: 0 }, "Only download cordmuffin from the official GitHub page. Copies from anywhere else can hide a token stealer.")
    );
}

export async function showFreeNotice() {
    // The web build is the second-account window some plugins open; the main window already covers it.
    if (IS_WEB) return;
    const g = globalThis as Record<symbol, unknown>;
    if (g[GLOBAL_FLAG]) return;
    g[GLOBAL_FLAG] = true;
    try {
        if (await DataStore.get(SEEN_KEY)) return;
        await onceReady;
        await DataStore.set(SEEN_KEY, true);
        Alerts.show({
            title: `cordmuffin by ${AUTHOR} is free`,
            body: body(),
            confirmText: "I understand",
            cancelText: "Official GitHub",
            onCancel: openRepo
        });
    } catch {
        // A missed notice is harmless; never let it break the plugin that started it.
    }
}
