/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserAreaButton, UserAreaRenderProps } from "@api/UserArea";
import definePlugin from "@utils/types";
import { useState } from "@webpack/common";

import { Fake, FAKES, IconStyle, settings, SHOW } from "./settings";
import { clearFakes, forgetAccount, onVoiceStates, outgoing, remember, toggleAll, toggleFake, useActiveFakes } from "./state";

const LABELS: Record<Fake, string> = {
    mute: "Fake Mute",
    deafen: "Fake Deafen",
    camera: "Fake Camera"
};

const DEVICES: Record<Fake, string> = {
    mute: "M12 2a4 4 0 0 0-4 4v4a4 4 0 0 0 8 0V6a4 4 0 0 0-4-4ZM6 10a1 1 0 0 0-2 0 8 8 0 0 0 7 7.940V20H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-2.060A8 8 0 0 0 20 10a1 1 0 1 0-2 0 6 6 0 0 1-12 0Z",
    deafen: "M12 3a9 9 0 0 0-8.95 10h1.87a5 5 0 0 1 4.1 2.13l1.37 1.97a3.1 3.1 0 0 1-.17 3.78 2.85 2.85 0 0 1-3.55.74 11 11 0 1 1 10.66 0c-1.27.71-2.73.23-3.55-.74a3.1 3.1 0 0 1-.17-3.78l1.38-1.97a5 5 0 0 1 4.1-2.13h1.86A9 9 0 0 0 12 3Z",
    camera: "M4 4a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-2.12a1 1 0 0 0 .55.9l3 1.5a1 1 0 0 0 1.45-.9V7.62a1 1 0 0 0-1.45-.9l-3 1.5a1 1 0 0 0-.55.9V7a3 3 0 0 0-3-3H4Z"
};

// The outline is what gets cut out of the device behind the badge.
const BADGES: Record<IconStyle, { shape: string; outline: string; }> = {
    ghost: {
        shape: "M12.500 23.200V17.300a5 5 0 0 1 10 0v5.900l-1.700-1.300-1.650 1.300-1.650-1.300-1.650 1.300-1.650-1.300ZM15.700 16.400a1.050 1.300 0 1 0 0 2.600 1.050 1.300 0 0 0 0-2.600Zm3.600 0a1.050 1.300 0 1 0 0 2.600 1.050 1.300 0 0 0 0-2.600Z",
        outline: "M12.500 23.200V17.300a5 5 0 0 1 10 0v5.900l-1.700-1.300-1.650 1.300-1.650-1.300-1.650 1.300-1.650-1.300Z"
    },
    mask: {
        shape: "M12 14.300c3.500 1.100 7.500 1.100 11 0v3.500c0 3-2.200 5-5.500 5.600-3.300-.600-5.500-2.600-5.500-5.600ZM13.700 17.600c.700 1 2.200 1.100 2.900.200-.600-1-2.100-1.200-2.900-.200Zm4.700.200c.700.900 2.200.800 2.900-.200-.800-1-2.300-.800-2.900.200Z",
        outline: "M12 14.300c3.500 1.100 7.500 1.100 11 0v3.500c0 3-2.200 5-5.500 5.600-3.300-.600-5.500-2.600-5.500-5.600Z"
    }
};

let iconCount = 0;

function FakeIcon({ fake, className, color = "currentColor" }: { fake: Fake; className?: string; color?: string; }) {
    const { iconStyle } = settings.use(["iconStyle"]);
    const { shape, outline } = BADGES[iconStyle] ?? BADGES.ghost;
    const [cutout] = useState(() => `vc-smokescreen-${iconCount++}`);

    return (
        <svg className={className} width="20" height="20" viewBox="0 0 24 24" fill={color} aria-hidden="true">
            <mask id={cutout}>
                <rect width="24" height="24" fill="white" />
                <path d={outline} fill="black" stroke="black" strokeWidth="3.2" strokeLinejoin="round" />
            </mask>
            <path d={DEVICES[fake]} mask={`url(#${cutout})`} />
            <path d={shape} fillRule="evenodd" />
        </svg>
    );
}

function SmokescreenButtons({ nameplate, iconForeground, hideTooltips }: UserAreaRenderProps) {
    const shown = settings.use(["showMute", "showDeafen", "showCamera"]);
    const active = useActiveFakes();

    return FAKES.filter(fake => shown[SHOW[fake]]).map(fake => {
        const on = active.includes(fake);
        const label = `${on ? "Turn Off" : "Turn On"} ${LABELS[fake]}`;

        return (
            <UserAreaButton
                key={fake}
                tooltipText={hideTooltips ? void 0 : label}
                aria-label={LABELS[fake]}
                icon={<FakeIcon fake={fake} className={nameplate != null && !on ? iconForeground : void 0} color={on ? "var(--status-danger)" : "currentColor"} />}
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
        icon: ({ className }) => <FakeIcon fake="deafen" className={className} />,
        render: SmokescreenButtons
    },

    flux: {
        LOGOUT: forgetAccount,
        VOICE_STATE_UPDATES: onVoiceStates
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
