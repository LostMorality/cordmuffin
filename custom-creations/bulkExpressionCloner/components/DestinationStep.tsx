/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Switch } from "@components/Switch";
import { classes } from "@utils/misc";
import type { Guild } from "@vencord/discord-types";
import { React, useMemo, useState } from "@webpack/common";

import type { CloneOptions, DestinationChoice, GuildSlots, SlotCounts, SlotKind } from "../types";
import { cl, describeCounts, freeSlots, getEligibleDestinations, getGuildSlots, NEW_GUILD_SLOTS } from "../utils";
import { GuildIcon } from "./GuildIcon";
import { SearchIcon } from "./icons";

const SLOT_KINDS: SlotKind[] = ["static", "animated", "sticker"];
const SLOT_LABELS: Record<SlotKind, string> = { static: "Static", animated: "Animated", sticker: "Stickers" };

export interface Plan {
    extraServers: number;
    extraServersUncapped: number;
    unplaceable: number;
}

export function computePlan(needed: SlotCounts, free: SlotCounts, options: CloneOptions): Plan {
    let extraUncapped = 0;
    const short = {} as SlotCounts;

    for (const kind of SLOT_KINDS) {
        short[kind] = Math.max(0, needed[kind] - free[kind]);
        extraUncapped = Math.max(extraUncapped, Math.ceil(short[kind] / NEW_GUILD_SLOTS[kind]));
    }

    const extraServers = options.overflow ? Math.min(extraUncapped, options.maxOverflowServers) : 0;
    let unplaceable = 0;
    for (const kind of SLOT_KINDS)
        unplaceable += Math.max(0, short[kind] - extraServers * NEW_GUILD_SLOTS[kind]);

    return { extraServers, extraServersUncapped: extraUncapped, unplaceable };
}

function SlotPills({ slots, needed }: { slots: GuildSlots; needed: SlotCounts; }) {
    return (
        <div className={cl("pills")}>
            {SLOT_KINDS.map(kind => {
                const { used, max } = slots[kind];
                const free = Math.max(0, max - used);
                const tight = needed[kind] > 0 && free < needed[kind];
                return (
                    <span
                        key={kind}
                        className={classes(cl("pill"), needed[kind] > 0 && (tight ? cl("pill-warn") : cl("pill-ok")))}
                        title={`${free} free ${SLOT_LABELS[kind].toLowerCase()} slot(s)`}
                    >
                        {SLOT_LABELS[kind]} {used}/{max}
                    </span>
                );
            })}
        </div>
    );
}

function OptionRow({ title, note, checked, onChange }: { title: string; note: string; checked: boolean; onChange(v: boolean): void; }) {
    return (
        <label className={cl("option")}>
            <div className={cl("option-text")}>
                <div className={cl("option-title")}>{title}</div>
                <div className={cl("option-note")}>{note}</div>
            </div>
            <Switch checked={checked} onChange={onChange} />
        </label>
    );
}

export interface DestinationStepProps {
    needed: SlotCounts;
    destination: DestinationChoice | null;
    setDestination(d: DestinationChoice): void;
    options: CloneOptions;
    setOptions: React.Dispatch<React.SetStateAction<CloneOptions>>;
    busy: boolean;
}

export function DestinationStep({ needed, destination, setDestination, options, setOptions, busy }: DestinationStepProps) {
    const [filter, setFilter] = useState("");

    const candidates = useMemo(
        () => getEligibleDestinations().map(guild => ({ guild, slots: getGuildSlots(guild) })),
        []
    );

    const shown = useMemo(() => {
        const q = filter.trim().toLowerCase();
        return q ? candidates.filter(c => c.guild.name.toLowerCase().includes(q)) : candidates;
    }, [candidates, filter]);

    const selectedGuild: Guild | null = destination?.mode === "existing"
        ? candidates.find(c => c.guild.id === destination.guildId)?.guild ?? null
        : null;

    const free: SlotCounts | null = destination?.mode === "create"
        ? NEW_GUILD_SLOTS
        : destination?.mode === "existing"
            ? freeSlots(candidates.find(c => c.guild.id === destination.guildId)?.slots ?? getGuildSlots(selectedGuild!))
            : null;

    const plan = free ? computePlan(needed, free, options) : null;
    const total = needed.static + needed.animated + needed.sticker;

    return (
        <div className={cl("dest")}>
            <div className={cl("dest-list-wrap")}>
                <div className={cl("search")}>
                    <input
                        className={cl("search-input")}
                        placeholder="Search your servers"
                        value={filter}
                        onChange={e => setFilter(e.currentTarget.value)}
                    />
                    <SearchIcon size={18} className={cl("search-icon")} />
                </div>

                <div className={cl("dest-list")} role="radiogroup" aria-label="Destination">
                    <div
                        role="radio"
                        tabIndex={0}
                        aria-checked={destination?.mode === "create"}
                        className={classes(cl("dest-row"), destination?.mode === "create" && cl("dest-row-active"))}
                        onClick={() => destination?.mode !== "create" && setDestination({ mode: "create", name: options.overflowBaseName })}
                        onKeyDown={e => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setDestination({ mode: "create", name: options.overflowBaseName }))}
                    >
                        <GuildIcon guild={null} fallback="plus" size={40} className={cl("dest-create-icon")} />
                        <div className={cl("dest-row-text")}>
                            <div className={cl("dest-row-name")}>Create a new server</div>
                            <div className={cl("dest-row-sub")}>Fresh server with 50 static, 50 animated and 5 sticker slots</div>
                        </div>
                    </div>

                    {destination?.mode === "create" && (
                        <div className={cl("dest-create")}>
                            <input
                                className={cl("text-input")}
                                value={destination.name}
                                maxLength={100}
                                placeholder="Server name"
                                autoFocus
                                onChange={e => setDestination({ mode: "create", name: e.currentTarget.value })}
                            />
                        </div>
                    )}

                    {shown.map(({ guild, slots }) => {
                        const active = destination?.mode === "existing" && destination.guildId === guild.id;
                        return (
                            <div
                                key={guild.id}
                                role="radio"
                                tabIndex={0}
                                aria-checked={active}
                                className={classes(cl("dest-row"), active && cl("dest-row-active"))}
                                onClick={() => setDestination({ mode: "existing", guildId: guild.id })}
                                onKeyDown={e => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setDestination({ mode: "existing", guildId: guild.id }))}
                            >
                                <GuildIcon guild={guild} size={40} />
                                <div className={cl("dest-row-text")}>
                                    <div className={cl("dest-row-name")}>{guild.name}</div>
                                    <SlotPills slots={slots} needed={needed} />
                                </div>
                            </div>
                        );
                    })}

                    {!shown.length && (
                        <div className={cl("empty")}>
                            {filter ? "No matching servers you can add expressions to" : "You can't add expressions to any of your servers. Create a new one instead"}
                        </div>
                    )}
                </div>
            </div>

            <div className={cl("dest-side")}>
                <div className={cl("card")}>
                    <div className={cl("card-title")}>Selected</div>
                    <div className={cl("card-body")}>{total} item{total === 1 ? "" : "s"}: {describeCounts(needed)}</div>
                </div>

                <div className={cl("card")}>
                    <OptionRow
                        title="Skip duplicates"
                        note="Don't upload anything whose name already exists in the destination."
                        checked={options.skipDuplicates}
                        onChange={v => setOptions(o => ({ ...o, skipDuplicates: v }))}
                    />
                    <OptionRow
                        title="Create servers when full"
                        note={`Make extra servers (up to ${options.maxOverflowServers}) once the destination runs out of slots.`}
                        checked={options.overflow}
                        onChange={v => setOptions(o => ({ ...o, overflow: v }))}
                    />
                    {options.overflow && (
                        <div className={cl("option-field")}>
                            <div className={cl("option-note")}>Name for extra servers</div>
                            <input
                                className={cl("text-input")}
                                value={options.overflowBaseName}
                                maxLength={95}
                                onChange={e => setOptions(o => ({ ...o, overflowBaseName: e.currentTarget.value }))}
                            />
                        </div>
                    )}
                </div>

                <div className={cl("card")}>
                    <div className={cl("card-title")}>Plan</div>
                    {!plan
                        ? <div className={cl("card-body")}>Pick a destination.</div>
                        : (
                            <div className={cl("card-body")}>
                                <div>
                                    {destination?.mode === "create" ? "New server" : selectedGuild?.name} has room for {describeCounts(free!)}.
                                </div>
                                {plan.extraServers > 0 && (
                                    <div className={cl("plan-info")}>
                                        Will create {plan.extraServers} extra server{plan.extraServers === 1 ? "" : "s"} for the overflow.
                                    </div>
                                )}
                                {plan.unplaceable > 0 && (
                                    <div className={cl("plan-warn")}>
                                        {plan.unplaceable} item{plan.unplaceable === 1 ? "" : "s"} won't fit and will be skipped
                                        {options.overflow && plan.extraServersUncapped > options.maxOverflowServers
                                            ? ` (needs ${plan.extraServersUncapped} extra servers; the limit is ${options.maxOverflowServers})`
                                            : options.overflow ? "" : ". Turn on \"Create servers when full\" to fit everything"}.
                                    </div>
                                )}
                                {options.skipDuplicates && <div className={cl("plan-muted")}>Duplicates are skipped, so the real numbers may come in lower.</div>}
                            </div>
                        )}
                </div>

                <div className={cl("plan-muted")}>
                    Discord rate-limits expression uploads hard, so big clones can take a while. Cloning keeps going in the background if you close this window.
                </div>
                {busy && <div className={cl("plan-warn")}>Another clone is still running. Wait for it to finish or cancel it first.</div>}
            </div>
        </div>
    );
}
