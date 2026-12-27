/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserAreaButton, UserAreaRenderProps } from "@api/UserArea";
import definePlugin, { type IconComponent } from "@utils/types";

import { Fake, FAKES, settings, SHOW } from "./settings";
import { clearFakes, forgetAccount, outgoing, remember, toggleAll, toggleFake, useActiveFakes } from "./state";

const LABELS: Record<Fake, string> = {
    mute: "Fake Mute",
    deafen: "Fake Deafen",
    camera: "Fake Camera"
};

const HAT = "M8.300 1.500h7.400l1 4.300H20a1 1 0 0 1 0 2H4a1 1 0 0 1 0-2h3.300Z";
const SHAPES: Record<Fake, string> = {
    mute: "M9 9.300h6V13a3 3 0 0 1-6 0ZM6 12h1.700v1a4.300 4.300 0 0 0 8.600 0v-1H18v1a6 6 0 0 1-5.100 5.930V20.800H16v1.700H8v-1.700h3.100v-1.870A6 6 0 0 1 6 13Z",
    deafen: "M4 16.500a8 8 0 0 1 2.200-7.200h2.500a6.200 6.200 0 0 0-2.900 6.200H8a1.500 1.500 0 0 1 1.500 1.500v3.500A1.500 1.500 0 0 1 8 22H6.500A2.500 2.500 0 0 1 4 19.500ZM20 16.500a8 8 0 0 0-2.200-7.200h-2.500a6.200 6.200 0 0 1 2.900 6.200H16a1.500 1.500 0 0 0-1.500 1.500v3.500A1.500 1.500 0 0 0 16 22h1.500a2.500 2.500 0 0 0 2.500-2.500Z",
    camera: "M4.500 9.500h10A1.500 1.500 0 0 1 16 11v2.300l4.200-2.500a.550.550 0 0 1 .800.500v8.400a.550.550 0 0 1-.800.500L16 17.700V20a1.500 1.500 0 0 1-1.500 1.500h-10A1.500 1.500 0 0 1 3 20v-9a1.500 1.500 0 0 1 1.500-1.500Z"
};

function fakeIcon(fake: Fake): IconComponent {
    return ({ className, color = "currentColor" }) => (
        <svg className={className} width="20" height="20" viewBox="0 0 24 24" fill={color} aria-hidden="true">
            <path d={HAT} />
            <path d={SHAPES[fake]} />
        </svg>
    );
}

const ICONS: Record<Fake, IconComponent> = {
    mute: fakeIcon("mute"),
    deafen: fakeIcon("deafen"),
    camera: fakeIcon("camera")
};

function SmokescreenButtons({ nameplate, iconForeground, hideTooltips }: UserAreaRenderProps) {
    const shown = settings.use(["showMute", "showDeafen", "showCamera"]);
    const active = useActiveFakes();

    return FAKES.filter(fake => shown[SHOW[fake]]).map(fake => {
        const Icon = ICONS[fake];
        const on = active.includes(fake);
        const label = `${on ? "Turn Off" : "Turn On"} ${LABELS[fake]}`;

        return (
            <UserAreaButton
                key={fake}
                tooltipText={hideTooltips ? void 0 : label}
                aria-label={LABELS[fake]}
                icon={<Icon className={nameplate != null && !on ? iconForeground : void 0} color={on ? "var(--status-danger)" : "currentColor"} />}
                role="switch"
                aria-checked={on}
                redGlow={on}
                plated={nameplate != null}
                onClick={() => toggleFake(fake)}
            />
        );
    });
}

function onKeyDown(e: KeyboardEvent) {
    if (!settings.store.keybind || e.code !== "KeyQ" || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (!e.repeat) toggleAll();
}

export default definePlugin({
    name: "Smokescreen",
    description: "Look muted, deafened or on camera to everyone else while you still hear and talk. Adds Fake Mute, Fake Deafen and Fake Camera buttons next to your real Mute and Deafen, each on its own.",
    tags: ["Voice", "Fun"],
    searchTerms: ["FakeDeafen", "FakeMute", "FakeCamera", "Fake Deafen", "Fake Mute", "Fake Camera"],
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    settings,

    patches: [
        {
            find: "voiceServerPing(){this.send(",
            replacement: [
                {
                    match: /voiceStateUpdate\((\i)\)\{(?=let\{guildId:)/,
                    replace: "$&$self.remember(this,$1);"
                },
                {
                    match: /channel_id:(\i),self_mute:(\i),self_deaf:(\i),self_video:(\i)/,
                    replace: "channel_id:$1,self_mute:$self.outgoing(\"mute\",$2,$1),self_deaf:$self.outgoing(\"deafen\",$3,$1),self_video:$self.outgoing(\"camera\",$4,$1)"
                }
            ]
        }
    ],

    userAreaButton: {
        icon: ICONS.deafen,
        render: SmokescreenButtons
    },

    flux: {
        LOGOUT: forgetAccount
    },

    remember,
    outgoing,

    start() {
        window.addEventListener("keydown", onKeyDown);
    },

    stop() {
        window.removeEventListener("keydown", onKeyDown);
        clearFakes();
    }
});
