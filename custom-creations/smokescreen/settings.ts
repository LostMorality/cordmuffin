/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

export const FAKES = ["mute", "deafen", "camera"] as const;
export type Fake = typeof FAKES[number];

export const settings = definePluginSettings({
    keybind: {
        type: OptionType.BOOLEAN,
        description: "Ctrl+Shift+Q turns off everything you're faking, and turns the same ones back on when pressed again. Works while Discord is focused.",
        default: true
    },
    lastUsed: {
        type: OptionType.CUSTOM,
        description: "What the shortcut turns back on.",
        default: ["mute", "deafen"] as Fake[]
    }
});
