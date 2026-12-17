/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { plugins as allPlugins, stopPlugin } from "@api/PluginManager";
import { definePluginSettings, migratePluginSettings, Settings, SettingsStore } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { FluxDispatcher } from "@webpack/common";

import { AddTimePanel, openAddStreamTime, startAddTime, stopAddTime } from "./addTime";
import { syncJobRole } from "./addTime/job";
import { enterAfk, exitAfk } from "./afk";
import { mountCallWidget, unmountCallWidget } from "./CallWidget";
import { startKeepAwake, stopKeepAwake, syncKeepAwake } from "./keepAwake";
import { currentUserId, migrateLegacy, migrateRandomSource, profile, type StreamProfile, updateProfile } from "./profile";
import { applySecondPresence, startSecondAccount, stopSecondAccount, syncQuietSecondAccount } from "./secondAccount";
import { startSoundMute, stopSoundMute } from "./sounds";
import { noteConnect, noteReports, refreshGoLive, startStreamFarm, stopStreamFarm, streamStatus, takePendingHangUp } from "./stream";
import { StreamFarm } from "./StreamFarm";
import { showNotice } from "./toast";
import { allowTracking, loadConsents, startReportWatch, stopConsents, stopReportWatch, trackingState } from "./tracking";
import { showFreeNotice } from "./freeNotice";

const NAME = "StreamIdler";
// The plugin's name until December 2026.
const OLD_NAME = "StreamTimeFarmer";

const logger = new Logger(NAME);

export const settings = definePluginSettings({
    streamFarm: {
        type: OptionType.COMPONENT,
        component: StreamFarm
    },
    muteMic: {
        type: OptionType.BOOLEAN,
        description: "Mute your mic when the farm joins the call. It's unmuted again when the farm stops. Deafen Both mutes it too, so this only matters with that off.",
        default: true
    },
    muteCallSounds: {
        type: OptionType.BOOLEAN,
        description: "Silence Discord's call sounds while the farm runs, including ringing from real calls. Message sounds stay on.",
        default: true
    },
    keepComputerAwake: {
        type: OptionType.BOOLEAN,
        description: "Keep your computer awake while the farm or AFK mode is on. The screen can still turn off.",
        default: false,
        onChange: () => syncKeepAwake()
    },
    deafenBoth: {
        type: OptionType.BOOLEAN,
        description: "Both accounts deafen themselves in the farm's call, so a call inside a call can't feed sound back. It's undone when the farm stops.",
        default: true
    },
    quietSecondAccount: {
        type: OptionType.BOOLEAN,
        description: "No notifications or taskbar badge from the second account. Open its window to read its messages.",
        default: true,
        onChange: value => syncQuietSecondAccount(value)
    },
    callWidget: {
        type: OptionType.BOOLEAN,
        description: "Show a small call widget in the bottom-right corner while a second account is logged in, to call, hang up and open its window.",
        default: true
    },
    farmFolder: {
        type: OptionType.STRING,
        description: "Folder for the farm window's files, like C:\\StreamFarm. Leave empty for Discord's own folder. If your antivirus blocks the farm window, pick a folder here and add it to your antivirus exclusions.",
        default: "",
        restartNeeded: false
    },
    hideTaskbarButton: {
        type: OptionType.BOOLEAN,
        description: "Hide the farm window's taskbar button and let clicks pass through it. This builds a small helper in the Farm Folder that antivirus often flags as suspicious, so add that folder to your exclusions first.",
        default: false
    },
    addTimeAnySource: {
        type: OptionType.BOOLEAN,
        description: "Let Add Streaming Time send while the farm streams your screen or a window you picked, not only its own window. Your second account sees whatever is streamed.",
        default: false
    },
    partTimeStreaming: {
        type: OptionType.BOOLEAN,
        description: "While an Add Streaming Time job runs, only go live for a few minutes around each hourly send and close the farm window in between. Discord only counts one report an hour, so the job adds the same time. The farm's own counter stops adding up while it rests.",
        default: false
    },
    addTimeFriends: {
        type: OptionType.BOOLEAN,
        description: "Friends mode: Add Streaming Time runs on your own Go Live in any call while a friend watches, instead of the farm. No second account or farm window needed.",
        default: false,
        onChange: () => syncJobRole()
    },
    friendsRestart: {
        type: OptionType.SELECT,
        description: "In Friends mode, your stream has to restart for a second about every 5 hours to keep adding time. Pick whether it does that on its own or asks you first with a box at the top of Discord.",
        options: [
            { label: "Never interrupt (ask me first)", value: "ask", default: true },
            { label: "Quick restart on its own", value: "quick" }
        ]
    },
    reportEvery: {
        type: OptionType.SELECT,
        description: "How often the farm restarts the stream to send Discord the time streamed so far. \"Only on hang up\" sends it once, when you hang up or close Discord, so a crash can lose more.",
        options: [
            { label: "Every 30 minutes", value: 30 },
            { label: "Every hour", value: 60, default: true },
            { label: "Every 2 hours", value: 120 },
            { label: "Every 4 hours", value: 240 },
            { label: "Only on hang up", value: 0 }
        ]
    },
    afkMode: {
        type: OptionType.BOOLEAN,
        description: "AFK mode is on (it comes back after Discord restarts).",
        default: false,
        hidden: true
    },
    widgetOpen: {
        type: OptionType.BOOLEAN,
        description: "The call widget is open, not minimized.",
        default: true,
        hidden: true
    },
    addTime: {
        type: OptionType.COMPONENT,
        component: () => <AddTimePanel />
    },
    jobBoxSpot: {
        type: OptionType.CUSTOM,
        default: null as { right: number; top: number; } | null,
        description: ""
    },
    jobBoxSmall: {
        type: OptionType.BOOLEAN,
        description: "The Add Streaming Time progress box is minimized.",
        default: true,
        hidden: true
    },
    showRenameNotice: {
        type: OptionType.BOOLEAN,
        description: "Tell the user once that StreamTimeFarmer was renamed.",
        default: false,
        hidden: true
    },
    showAddTimeBackNotice: {
        type: OptionType.BOOLEAN,
        description: "Tell the user once that Add Streaming Time is back.",
        default: false,
        hidden: true
    },
    profiles: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, StreamProfile>,
        description: ""
    }
});

// The stream farm used to be part of GameTimeSpoof, which is called GameIdler now. Its settings move over once,
// before plugins start, and if it was in use there this plugin starts turned on, so the update doesn't switch it off.
// GameIdler renames its own settings when its file loads, which can be before or after this one, so leftovers are
// looked for under both names.
const MOVED: Record<string, string> = { streamMute: "muteMic", streamDeafen: "deafenBoth", streamWidget: "callWidget", streamProfiles: "profiles" };

function moveFromGameTimeSpoof() {
    const { plugins } = SettingsStore.plain;
    for (const from of ["GameIdler", "GameTimeSpoof"]) {
        const old = plugins[from];
        const keys = old ? Object.keys(old).filter(k => k.startsWith("stream")) : [];
        if (!keys.length) continue;

        const mine = plugins[NAME] ??= { enabled: false };
        for (const key of keys) {
            // Keys from before the settings were per account keep their names; migrateLegacy sorts them out on start.
            const to = MOVED[key] ?? key;
            if (!Object.hasOwn(mine, to)) mine[to] = old[key];
            delete old[key];
        }

        const profiles = Object.values(mine.profiles ?? {}) as Partial<StreamProfile>[];
        const used = profiles.some(p => p.role && p.role !== "off" || p.hostSecond || p.account)
            || mine.streamRole && mine.streamRole !== "off" || !!mine.streamHostSecond;
        if (used && old.enabled) mine.enabled = true;
        SettingsStore.markAsChanged();
        logger.info(`Moved the stream farm's settings over from ${from}`);
    }
}

// Deafening used to be the viewer's alone, so the old key keeps its answer when it becomes the one for both accounts.
function renameDeafenSetting() {
    const mine = SettingsStore.plain.plugins?.[NAME];
    if (!mine || !Object.hasOwn(mine, "deafenViewer")) return;
    if (!Object.hasOwn(mine, "deafenBoth")) mine.deafenBoth = mine.deafenViewer;
    delete mine.deafenViewer;
    SettingsStore.markAsChanged();
}

// The rename goes first: the moves below create this plugin's settings, after which nothing would be renamed.
function moveSettings() {
    const { plugins } = SettingsStore.plain;
    const old = NAME in plugins ? null : plugins[OLD_NAME];
    migratePluginSettings(NAME, OLD_NAME);
    moveFromGameTimeSpoof();
    renameDeafenSetting();
    const mine = plugins[NAME];
    if (!mine) return;
    // Only someone who had StreamTimeFarmer on or set up hears about the rename; a new user has nothing to be told.
    const renamed = !!old && (!!old.enabled || Object.keys(old.profiles ?? {}).length > 0);
    // v1.2.5 removed Add Streaming Time and already told its users so. Its rename notice flag was cleared once shown,
    // which only a v1.2.5 install has: those users hear that it's back.
    const tellBack = !renamed && !old && mine.showRenameNotice === false && !Object.hasOwn(mine, "showAddTimeBackNotice");
    if (renamed) mine.showRenameNotice = true;
    if (tellBack) mine.showAddTimeBackNotice = true;
    if (renamed || tellBack) SettingsStore.markAsChanged();
}

try {
    moveSettings();
} catch (e) {
    logger.error("Couldn't move the stream farm's settings over", e);
}

const RENAME_NOTICE = "StreamTimeFarmer is now StreamIdler. Everything works the same, Add Streaming Time included.";
const ADD_TIME_BACK_NOTICE = "Add Streaming Time is back. It was removed by mistake: Discord still counts it. Open it from the toolbox or StreamIdler's settings.";
const OLD_COPY_NOTICE = "An old copy of StreamTimeFarmer is still installed. Delete its folder.";

let active = false;
export const pluginActive = () => active;

// A StreamTimeFarmer folder left behind next to this one would run a second farm in the same call. It's stopped if it
// already started, and switched off so it doesn't start later in this launch or the next.
let oldCopyNoted = false;
function stopOldCopy() {
    const old = allPlugins[OLD_NAME];
    if (!old) return;
    try {
        if (old.started) stopPlugin(old);
        const saved = Settings.plugins[OLD_NAME];
        if (saved?.enabled) saved.enabled = false;
    } catch (e) {
        logger.error("Couldn't stop the old StreamTimeFarmer", e);
    }
    if (oldCopyNoted) return;
    oldCopyNoted = true;
    showNotice(OLD_COPY_NOTICE, "critical", NAME, true);
}

// Switching accounts doesn't reload Discord, so the stream farm and second account restart for whoever is logged in
// now. Both run outside Discord's dispatch, since stopping leaves the call, which dispatches too.
let streamUser = "";
function followAccount() {
    setTimeout(() => {
        const id = currentUserId();
        if (!active || id === streamUser) return;
        streamUser = id;
        stopStreamFarm();
        stopSecondAccount();
        if (!id) return;
        migrateLegacy(id);
        startStreamFarm();
        startSecondAccount();
    });
}

// Stream farm settings belong to the account that's logged in. Changes that alter what the farm does restart it.
// Right after the user left the call in Discord, pressing Call starts a new one; any other change keeps it ended.
export function changeStreamProfile(patch: Partial<StreamProfile>) {
    const hungUp = takePendingHangUp();
    if (hungUp && patch.role !== "streamer") patch = { ...patch, role: "off" };
    const before = profile();
    updateProfile(patch);
    if (!active) return;
    const after = profile();
    if (hungUp || before.role !== after.role || before.where !== after.where || before.channel !== after.channel || before.partner !== after.partner) startStreamFarm();
    else if (before.source !== after.source || JSON.stringify(before.farmGame) !== JSON.stringify(after.farmGame)) refreshGoLive();
    if (hungUp || before.role !== after.role || before.hostSecond !== after.hostSecond) startSecondAccount();
    else if (before.secondPresence !== after.secondPresence) applySecondPresence();
}

// A failed look at the privacy settings must never stop the farm from starting.
const loadTracking = () => {
    try {
        void loadConsents();
    } catch (e) {
        logger.warn("Couldn't load the privacy settings", e);
    }
};
let stopNotingReports: (() => void) | undefined;
// The last report goes out a moment after the stream ends, so the report watch stays on this long after a stop.
const UNHOOK_AFTER_MS = 30_000;
let unhookTimer: ReturnType<typeof setTimeout> | undefined;
function unhookReports() {
    clearTimeout(unhookTimer);
    unhookTimer = undefined;
    stopReportWatch();
    stopNotingReports?.();
    stopNotingReports = undefined;
}

export default definePlugin({
    name: "StreamIdler",
    description: "Streams a small hidden window to a second account of yours, logged in right inside Discord, so your Streaming badge time keeps counting.",
    tags: ["Voice", "Fun"],
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    settings,

    toolboxActions: {
        "Add Streaming Time": () => openAddStreamTime()
    },

    // Read by the streaming Discord when this one runs as its second account.
    streamFarmStatus: () => streamStatus(),
    configureStreamFarm: (patch: Partial<StreamProfile>) => changeStreamProfile(patch),
    trackingState,
    allowTracking,

    start() {
        void showFreeNotice();
        active = true;
        stopOldCopy();
        streamUser = currentUserId();
        migrateLegacy(streamUser);
        try {
            migrateRandomSource();
        } catch (e) {
            logger.error("Couldn't move profiles off the random window source", e);
        }
        FluxDispatcher.subscribe("CONNECTION_OPEN", noteConnect);
        FluxDispatcher.subscribe("CONNECTION_OPEN", followAccount);
        FluxDispatcher.subscribe("LOGOUT", followAccount);
        FluxDispatcher.subscribe("CONNECTION_OPEN", loadTracking);
        unhookReports();
        startReportWatch();
        startSoundMute();
        stopNotingReports = noteReports();
        loadTracking();
        startStreamFarm();
        syncQuietSecondAccount();
        startSecondAccount();
        mountCallWidget();
        if (settings.store.afkMode) enterAfk();
        startKeepAwake();
        startAddTime();
        if (settings.store.showRenameNotice) {
            settings.store.showRenameNotice = false;
            settings.store.showAddTimeBackNotice = false;
            showNotice(RENAME_NOTICE, "default", NAME, true);
        } else if (settings.store.showAddTimeBackNotice) {
            settings.store.showAddTimeBackNotice = false;
            showNotice(ADD_TIME_BACK_NOTICE, "default", NAME, true);
        }
    },

    stop() {
        active = false;
        stopAddTime();
        stopKeepAwake();
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", noteConnect);
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", followAccount);
        FluxDispatcher.unsubscribe("LOGOUT", followAccount);
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", loadTracking);
        stopConsents();
        stopStreamFarm();
        stopSecondAccount();
        clearTimeout(unhookTimer);
        unhookTimer = setTimeout(unhookReports, UNHOOK_AFTER_MS);
        stopSoundMute();
        unmountCallWidget();
        exitAfk(false);
    }
});
