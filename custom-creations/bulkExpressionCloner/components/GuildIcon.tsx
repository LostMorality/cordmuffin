/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { getGuildAcronym } from "@utils/discord";
import { classes } from "@utils/misc";
import type { Guild } from "@vencord/discord-types";

import { cl, getGuildIconUrl } from "../utils";
import { GlobeIcon, PlusIcon } from "./icons";

interface GuildIconProps {
    guild: Guild | null;
    size: number;
    fallback?: "globe" | "plus";
    className?: string;
}

export function GuildIcon({ guild, size, fallback = "globe", className }: GuildIconProps) {
    const style = { width: size, height: size, fontSize: Math.max(8, Math.round(size / 3)) };

    if (!guild) {
        return (
            <div className={classes(cl("guild-icon"), cl("guild-icon-fallback"), className)} style={style}>
                {fallback === "plus" ? <PlusIcon size={Math.round(size * 0.6)} /> : <GlobeIcon size={Math.round(size * 0.6)} />}
            </div>
        );
    }

    const url = getGuildIconUrl(guild, size <= 32 ? 64 : 128);
    if (url)
        return <img className={classes(cl("guild-icon"), className)} style={style} src={url} alt="" draggable={false} />;

    return (
        <div className={classes(cl("guild-icon"), cl("guild-icon-acronym"), className)} style={style}>
            {getGuildAcronym(guild)}
        </div>
    );
}
