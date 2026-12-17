/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { onceReady } from "@webpack";
import { Alerts } from "@webpack/common";

// People sell these plugins to others and then hand over a link to the free repo. Tell every user once that cordmuffin
// is free and where the real copy lives. Several cordmuffin plugins ship this same file; the shared key and the global
// flag make sure only one of them ever shows it.
const SEEN_KEY = "cordmuffin-free-notice-v1";
const GLOBAL_FLAG = Symbol.for("cordmuffin.freeNotice");
const REPO = "https://github.com/LostMorality/cordmuffin";

function openRepo() {
    if (VencordNative?.native?.openExternal) void VencordNative.native.openExternal(REPO);
    else window.open(REPO, "_blank", "noopener");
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
            title: "cordmuffin is free",
            body: "Every cordmuffin plugin is free and has never been sold. If someone made you pay for it, you were scammed: report them to Discord. The only real copy is on GitHub; copies from anywhere else can hide a token stealer.",
            confirmText: "Got it",
            cancelText: "Open GitHub",
            onCancel: openRepo
        });
    } catch {
        // A missed notice is harmless; never let it break the plugin that started it.
    }
}
