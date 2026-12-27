/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

import type { CloneOptions } from "./types";

export const settings = definePluginSettings({
    uploadDelay: {
        type: OptionType.NUMBER,
        description: "Delay between uploads in milliseconds. Rate limits are handled automatically either way; a small delay just hits them less often.",
        default: 1500
    },
    skipDuplicates: {
        type: OptionType.BOOLEAN,
        description: "Skip emojis/stickers whose name already exists in the destination",
        default: true
    },
    createOverflowServers: {
        type: OptionType.BOOLEAN,
        description: "When the destination runs out of slots, create new servers and keep going",
        default: true
    },
    maxOverflowServers: {
        type: OptionType.NUMBER,
        description: "Maximum number of extra servers a single clone may create",
        default: 5
    },
    glassMode: {
        type: OptionType.SELECT,
        description: "Translucent cloner window for glass/transparent themes",
        options: [
            { label: "Auto (detect from your theme)", value: "auto", default: true },
            { label: "Always translucent", value: "on" },
            { label: "Always solid", value: "off" }
        ]
    },
    newServerName: {
        type: OptionType.STRING,
        description: "Default name for servers created by the cloner",
        default: "Expression Vault"
    }
});

export function getDefaultOptions(): CloneOptions {
    const s = settings.store;
    return {
        skipDuplicates: s.skipDuplicates,
        overflow: s.createOverflowServers,
        overflowBaseName: s.newServerName,
        maxOverflowServers: Math.max(0, Math.floor(s.maxOverflowServers)),
        delayMs: Math.max(0, Math.floor(s.uploadDelay))
    };
}

export function rememberOptions(options: CloneOptions) {
    const s = settings.store;
    s.skipDuplicates = options.skipDuplicates;
    s.createOverflowServers = options.overflow;
    s.newServerName = options.overflowBaseName;
}
