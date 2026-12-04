/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { plugins } from "@api/PluginManager";
import { Settings, useSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { classNameFactory } from "@utils/css";
import { relaunch } from "@utils/native";
import { Alerts, ChannelStore, PermissionsBits, PermissionStore, RestAPI, Select, SelectedChannelStore, TextInput, useEffect, useMemo, useState, useStateFromStores } from "@webpack/common";

import { changeStreamProfile } from ".";
import { formatTime, SecondAccountCard, useStreamStatus } from "./CallWidget";
import { FARM_SOURCE, type FarmGame, type StreamProfile, useProfile } from "./profile";
import { canUseFarmWindow, captureSources, gameSlotTaken, isFarmWindow, resetStreamCount, streamFarmRunning } from "./stream";
import { ReportStatus, TrackingWarning } from "./TrackingWarning";

const cl = classNameFactory("vc-stf-");

function Choice({ label, options, value, onChange }: { label: string; options: { label: string; value: string; }[]; value: string; onChange(v: string): void; }) {
    return (
        <div className={cl("stream-row")} role="group" aria-label={label}>
            <span className={cl("stream-label")} aria-hidden="true">{label}</span>
            <div className={cl("stream-grow")}>
                <Select options={options} select={onChange} isSelected={v => v === value} serialize={String} />
            </div>
        </div>
    );
}

function SourcePicker({ streamSource }: { streamSource: string; }) {
    const [names, setNames] = useState<string[]>([]);

    const refresh = () => captureSources()
        .then(list => setNames([...new Set(list.filter(s => s.id.startsWith("window:") && !isFarmWindow(s)).map(s => s.name))]))
        .catch(() => setNames([]));
    useEffect(() => void refresh(), []);

    const options = [{ label: canUseFarmWindow() ? "Farm window (best)" : "Farm window", value: FARM_SOURCE }, { label: "Entire screen", value: "screen" }, ...names.map(n => ({ label: n, value: n }))];
    // "random" was the old default and is shown as the farm window, so it isn't listed as a window of its own.
    if (streamSource && streamSource !== "random" && !options.some(o => o.value === streamSource)) options.push({ label: `${streamSource} (not open)`, value: streamSource });

    return (
        <>
            <div className={cl("stream-row")} role="group" aria-label="What to stream">
                <div className={cl("stream-grow")}>
                    <Select
                        options={options}
                        select={v => changeStreamProfile({ source: v })}
                        isSelected={v => v === (!streamSource || streamSource === "random" ? FARM_SOURCE : streamSource)}
                        serialize={String}
                        maxVisibleItems={10}
                    />
                </div>
                <Button size="small" variant="secondary" onClick={refresh}>Refresh</Button>
            </div>
            {!canUseFarmWindow() && (
                <div className={cl("stream-note")}>The farm window only runs in Discord's desktop app on Windows, after Discord was fully quit and opened again once.</div>
            )}
        </>
    );
}

interface DetectableApp { id: string; name: string; executables?: { os: string; name: string; is_launcher?: boolean; }[]; cover_image_hash?: string | null; icon_hash?: string | null; }

let detectable: Promise<DetectableApp[]> | null = null;
function loadDetectable() {
    detectable ??= RestAPI.get({ url: "/applications/detectable" }).then(res => (res.body as DetectableApp[]).filter(a => a?.id && a.name && a.executables?.some(e => e.os === "win32")));
    detectable.catch(() => detectable = null);
    return detectable;
}

function toFarmGame(app: DetectableApp): FarmGame {
    const exe = app.executables!.find(e => e.os === "win32" && !e.is_launcher) ?? app.executables!.find(e => e.os === "win32")!;
    const hash = app.cover_image_hash || app.icon_hash;
    return {
        id: app.id,
        name: app.name,
        exeName: exe.name.replace(/^>/, "").replace(/^.*[\\/]/, "") || `${app.name.replace(/[^\w]/g, "")}.exe`,
        cover: hash ? `https://cdn.discordapp.com/app-icons/${app.id}/${hash}.png?size=512` : ""
    };
}

// Game mode: the farm window takes a game's name and cover, and Discord shows the stream as that game.
function GamePicker({ game }: { game: FarmGame | null; }) {
    const [apps, setApps] = useState<DetectableApp[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [query, setQuery] = useState("");
    const search = query.trim().toLowerCase();

    useEffect(() => {
        if (search.length < 2 || apps) return;
        let gone = false;
        setFailed(false);
        loadDetectable().then(list => !gone && setApps(list), () => !gone && setFailed(true));
        return () => void (gone = true);
    }, [search.length >= 2, attempt]);

    const matches = useMemo(() => {
        if (!apps || search.length < 2) return [];
        // Exact names first, then the shortest names starting with the search, so the best-known game isn't cut off.
        const starts = apps.filter(a => a.name.toLowerCase().startsWith(search))
            .sort((a, b) => Number(b.name.toLowerCase() === search) - Number(a.name.toLowerCase() === search) || a.name.length - b.name.length);
        const rest = apps.filter(a => !a.name.toLowerCase().startsWith(search) && a.name.toLowerCase().includes(search));
        return [...starts, ...rest].slice(0, 8);
    }, [apps, search]);

    const pick = (next: FarmGame | null) => {
        setQuery("");
        changeStreamProfile({ farmGame: next });
    };

    return (
        <>
            <span className={cl("stream-label")} title="Optional. Discord shows the stream as the game you pick.">Show as a game</span>
            <div className={cl("stream-row")}>
                <span className={cl("stream-grow")}>{game ? `Streaming ${game.name}` : "Not a game: it streams as itself."}</span>
                {game && <Button size="small" variant="secondary" onClick={() => pick(null)}>Don't show as a game</Button>}
            </div>
            {game && gameSlotTaken() && (
                <div className={cl("stream-note")}>gameSessionSpoofer is showing a game right now, so the farm window streams as itself until that ends.</div>
            )}
            <div className={cl("stream-row")}>
                <div className={cl("stream-grow")}>
                    <TextInput value={query} onChange={setQuery} placeholder="Search for a game" aria-label="Search for a game" />
                </div>
            </div>
            {search.length >= 2 && (
                <div className={cl("stream-games")} aria-live="polite">
                    {failed ? <>Couldn't load Discord's game list. <Button size="small" variant="secondary" onClick={() => setAttempt(n => n + 1)}>Try again</Button></>
                        : !apps ? "Loading games..."
                            : !matches.length ? "No game with that name."
                                : matches.map(app => (
                                    <button key={app.id} className={cl("stream-game")} onClick={() => pick(toFarmGame(app))}>{app.name}</button>
                                ))}
                </div>
            )}
        </>
    );
}

function askCallIdleRestart() {
    Alerts.show({
        title: "Restart Discord now?",
        body: "DisableCallIdle starts working after Discord restarts. The farm picks up again by itself afterwards.",
        confirmText: "Restart now",
        cancelText: "Later",
        onConfirm: relaunch
    });
}

// DisableCallIdle patches Discord as it starts, so switching it on only takes effect after a restart.
function CallIdleWarning() {
    const { plugins: pluginSettings } = useSettings(["plugins.DisableCallIdle.enabled"]);
    const plugin = plugins.DisableCallIdle;
    if (!plugin) return null;
    const enabled = !!pluginSettings.DisableCallIdle?.enabled;
    if (enabled && plugin.started) return null;

    const turnOn = () => {
        Settings.plugins.DisableCallIdle ??= { enabled: false };
        Settings.plugins.DisableCallIdle.enabled = true;
        askCallIdleRestart();
    };

    return (
        <div className={cl("warn")}>
            <div className={cl("warn-title")}>{enabled ? "Restart Discord to finish turning on DisableCallIdle" : "DisableCallIdle is off"}</div>
            <div>
                {enabled
                    ? "It's on, but it only starts working after Discord restarts."
                    : "Without it, Discord can end the call after 3 minutes alone or after you've been away a while."}
            </div>
            <div className={cl("stream-row")}>
                {enabled
                    ? <Button size="small" onClick={relaunch}>Restart Discord</Button>
                    : <Button size="small" onClick={turnOn}>Turn it on</Button>}
            </div>
        </div>
    );
}

function StreamFarmPanel() {
    const status = useStreamStatus();
    const { role, channel: channelId, where, countedMs, hostSecond, source, secondPresence, farmGame } = useProfile();
    const farmWindow = canUseFarmWindow() && (!source || source === FARM_SOURCE || source === "random");
    const channel = useStateFromStores([ChannelStore], () => channelId.trim() ? ChannelStore.getChannel(channelId.trim()) : null, [channelId]);
    // Only a server voice channel can be the meeting place; not a DM call, and not a stage (its audience can't go live).
    const serverVoiceId = useStateFromStores([SelectedChannelStore, ChannelStore], () => {
        const id = SelectedChannelStore.getVoiceChannelId();
        const type = id ? ChannelStore.getChannel(id)?.type : undefined;
        return type === 2 ? id : null;
    });
    // The same check the farm makes before it joins, so a channel this account can't enter is caught while picking.
    const cantJoin = useStateFromStores([PermissionStore, ChannelStore], () => {
        if (channel?.type !== 2 || channel.id === serverVoiceId) return false;
        try {
            return !PermissionStore.can(PermissionsBits.VIEW_CHANNEL, channel) || !PermissionStore.can(PermissionsBits.CONNECT, channel);
        } catch {
            return false;
        }
    }, [channel, serverVoiceId]);
    const running = streamFarmRunning();
    const total = running ? status.countedMs : countedMs;

    const useCurrent = () => {
        if (serverVoiceId) changeStreamProfile({ channel: serverVoiceId });
    };

    // This account is the second account of another Discord: that Discord runs everything.
    if (role === "viewer") {
        return (
            <div className={cl("stream")}>
                <div className={cl("stream-status", `stream-${status.phase}`)}>
                    <div>This account is the second account of another Discord's stream farm. {status.detail}</div>
                </div>
            </div>
        );
    }

    return (
        <div className={cl("stream")}>
            <Paragraph>
                The Streaming badge only counts time when someone else watches your stream. Log your other account in
                below, then press Call. This account streams a small hidden window, and the other account joins and
                watches, muted and deafened. Hang up to end it.
            </Paragraph>
            <Paragraph>
                Discord only counts streaming that really happens, as it happens: an hour of the farm running and being
                watched adds about an hour. Nothing can add time faster.
            </Paragraph>

            <TrackingWarning />

            <CallIdleWarning />

            <SecondAccountCard />

            {hostSecond && (
                <>
                    <Choice
                        label="Meet in"
                        value={where}
                        onChange={v => changeStreamProfile({ where: v as StreamProfile["where"] })}
                        options={[
                            { label: "A DM call", value: "dm" },
                            { label: "Server voice channel", value: "server" }
                        ]}
                    />

                    <Choice
                        label="2nd account status"
                        value={secondPresence}
                        onChange={v => changeStreamProfile({ secondPresence: v as StreamProfile["secondPresence"] })}
                        options={[
                            { label: "Leave it as it is", value: "" },
                            { label: "Online", value: "online" },
                            { label: "Idle", value: "idle" },
                            { label: "Do Not Disturb", value: "dnd" },
                            { label: "Invisible", value: "invisible" }
                        ]}
                    />

                    {where === "server" && <div className={cl("stream-row")}>
                        <span className={cl("stream-label")}>Voice channel</span>
                        <span className={cl("stream-grow")}>{channel ? channel.type === 2 ? `#${channel.name}` : "Not a server voice channel" : channelId ? "Not found" : "None picked"}</span>
                        <Button size="small" variant="secondary" onClick={useCurrent} disabled={!serverVoiceId}>
                            Use the one I'm in
                        </Button>
                    </div>}
                    {where === "server" && cantJoin && channel && (
                        <div className={cl("stream-note")} role="alert">This account can't join {channel.name}. Pick another voice channel.</div>
                    )}
                    {where === "server" && <Paragraph>Each report restart may notify members of a small server. A DM call avoids that.</Paragraph>}

                    <span className={cl("stream-label")} title="Nobody sees it but your other account.">What to stream</span>
                    <SourcePicker streamSource={source} />
                    {farmWindow && <GamePicker game={farmGame} />}
                </>
            )}

            {(hostSecond || total > 0) && (
                <div className={cl("stream-time")}>Time streamed while watched (not Discord's count): {formatTime(total)}</div>
            )}
            {hostSecond && <ReportStatus />}
            {total > 0 && (
                <Button
                    size="small"
                    variant="dangerSecondary"
                    onClick={() => Alerts.show({
                        title: "Reset this total?",
                        body: "This only clears the plugin's own number. Discord's count doesn't change.",
                        confirmText: "Reset",
                        cancelText: "Cancel",
                        onConfirm: resetStreamCount
                    })}
                >
                    Reset total
                </Button>
            )}
        </div>
    );
}

export const StreamFarm = ErrorBoundary.wrap(StreamFarmPanel, { noop: true });
