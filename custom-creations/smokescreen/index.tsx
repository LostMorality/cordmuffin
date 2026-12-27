/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { HeadphonesIcon, Microphone, VideoIcon } from "@components/Icons";
import definePlugin, { type IconComponent } from "@utils/types";
import type { ComponentType, ReactNode } from "react";

import { Fake, FAKES, settings } from "./settings";
import { clearFakes, forgetAccount, outgoing, remember, toggleAll, toggleFake, useActiveFakes } from "./state";

const LABELS: Record<Fake, string> = {
    mute: "Fake Mute",
    deafen: "Fake Deafen",
    camera: "Fake Camera"
};

const ICONS: Record<Fake, IconComponent> = {
    mute: Microphone,
    deafen: HeadphonesIcon,
    camera: VideoIcon
};

interface RowProps {
    label: ReactNode;
    sublabel?: ReactNode;
    icon: ComponentType;
    trailing?: ReactNode;
    onClick?(): void;
}

// Discord's own row in the account window, picked up by the first patch.
let AccountRow: ComponentType<RowProps> | null = null;

function rowIcon(Icon: IconComponent) {
    return () => <Icon width={16} height={16} />;
}

const ROW_ICONS = {
    mute: rowIcon(ICONS.mute),
    deafen: rowIcon(ICONS.deafen),
    camera: rowIcon(ICONS.camera)
} satisfies Record<Fake, ComponentType>;

function Switch({ on }: { on: boolean; }) {
    return (
        <svg width="28" height="16" viewBox="0 0 28 16" role="img" aria-label={on ? "On" : "Off"}>
            <rect width="28" height="16" rx="8" fill={on ? "var(--status-danger)" : "var(--interactive-muted)"} />
            <circle cx={on ? 20 : 8} cy="8" r="6" fill="#fff" />
        </svg>
    );
}

interface GroupProps {
    Card: ComponentType<{ className?: string; children: ReactNode; }>;
    List: ComponentType<{ "aria-label"?: string; children: ReactNode; }>;
    className: string;
}

const SmokescreenGroup = ErrorBoundary.wrap(({ Card, List, className }: GroupProps) => {
    const active = useActiveFakes();
    const Row = AccountRow;
    if (!Row) return null;

    return (
        <Card className={className}>
            <List aria-label="Smokescreen">
                {FAKES.map(fake => (
                    <Row
                        key={fake}
                        label={LABELS[fake]}
                        sublabel={fake === "deafen" && active.includes(fake) ? "Soundboard is off too" : null}
                        icon={ROW_ICONS[fake]}
                        trailing={<Switch on={active.includes(fake)} />}
                        onClick={() => toggleFake(fake)}
                    />
                ))}
            </List>
        </Card>
    );
}, { noop: true });

function onKeyDown(e: KeyboardEvent) {
    if (!settings.store.keybind || e.code !== "KeyQ" || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (!e.repeat) toggleAll();
}

export default definePlugin({
    name: "Smokescreen",
    description: "Look muted, deafened or on camera to everyone else while you still hear and talk. Click your name at the bottom left and flip Fake Mute, Fake Deafen or Fake Camera, each on its own.",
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
        },
        {
            find: '"UserProfileAccountPopout"',
            group: true,
            replacement: [
                {
                    match: /(?<=\(0,\i\.jsx\)\()\i(?=,\{action:"PRESS_SET_STATUS")/,
                    replace: "$self.AccountRow=$&"
                },
                {
                    match: /\(0,(\i)\.jsx\)\((\i\.\i\.Overlay),\{className:(\i\.\i),children:\(0,\i\.jsxs\)\((\i),\{children:\[(?:\i,)?\i,\i\]\}\)\}\)(?=\]\}\))/g,
                    replace: "$&,(0,$1.jsx)($self.SmokescreenGroup,{Card:$2,List:$4,className:$3})"
                }
            ]
        }
    ],

    set AccountRow(row: ComponentType<RowProps> | null) {
        AccountRow = row;
    },

    flux: {
        LOGOUT: forgetAccount
    },

    SmokescreenGroup,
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
