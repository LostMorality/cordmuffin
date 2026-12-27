/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

export const FAKES = ["mute", "deafen", "camera"] as const;
export type Fake = typeof FAKES[number];

export const SHOW = {
    mute: "showMute",
    deafen: "showDeafen",
    camera: "showCamera"
} as const satisfies Record<Fake, string>;

export type IconStyle = "ghost" | "mask";

export const settings = definePluginSettings({
    iconStyle: {
        type: OptionType.SELECT,
        description: "The mark that tells the fake buttons apart from the real ones.",
        options: [
            { label: "Ghost", value: "ghost", default: true },
            { label: "Mask", value: "mask" }
        ]
    },
    showMute: {
        type: OptionType.BOOLEAN,
        description: "Show the Fake Mute button.",
        default: true
    },
    showDeafen: {
        type: OptionType.BOOLEAN,
        description: "Show the Fake Deafen button.",
        default: true
    },
    showCamera: {
        type: OptionType.BOOLEAN,
        description: "Show the Fake Camera button.",
        default: true
    },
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
