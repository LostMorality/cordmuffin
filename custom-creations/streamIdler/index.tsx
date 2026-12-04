/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import * as DataStore from "@api/DataStore";
import { plugins as allPlugins, stopPlugin } from "@api/PluginManager";
import { definePluginSettings, migratePluginSettings, Settings, SettingsStore } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { FluxDispatcher } from "@webpack/common";

import { enterAfk, exitAfk } from "./afk";
import { mountCallWidget, unmountCallWidget } from "./CallWidget";
import { startKeepAwake, stopKeepAwake, syncKeepAwake } from "./keepAwake";
import { currentUserId, migrateLegacy, migrateRandomSource, profile, profileFor, type StreamProfile, type StreamRole, updateProfile, updateProfileFor } from "./profile";
import { applySecondPresence, startSecondAccount, stopSecondAccount, syncQuietSecondAccount } from "./secondAccount";
import { startSoundMute, stopSoundMute } from "./sounds";
import { noteConnect, noteReports, refreshGoLive, startStreamFarm, stopStreamFarm, streamStatus, takePendingHangUp } from "./stream";
import { StreamFarm } from "./StreamFarm";
import { showNotice } from "./toast";
import { allowTracking, loadConsents, startReportWatch, stopConsents, stopReportWatch, trackingState } from "./tracking";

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
    showRenameNotice: {
        type: OptionType.BOOLEAN,
        description: "Tell the user once that StreamTimeFarmer was renamed and Add Streaming Time removed.",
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

// Settings of the removed Add Streaming Time.
const DROPPED = ["addTimeAnySource", "partTimeStreaming", "jobBoxSpot", "jobBoxSmall"];

// The rename goes first: the moves below create this plugin's settings, after which nothing would be renamed.
function moveSettings() {
    const { plugins } = SettingsStore.plain;
    const old = NAME in plugins ? null : plugins[OLD_NAME];
    migratePluginSettings(NAME, OLD_NAME);
    moveFromGameTimeSpoof();
    renameDeafenSetting();
    const mine = plugins[NAME];
    if (!mine) return;
    const dropped = DROPPED.filter(key => Object.hasOwn(mine, key));
    for (const key of dropped) delete mine[key];
    // Only someone who had StreamTimeFarmer on or set up hears about the rename; a new user has nothing to be told.
    const renamed = !!old && (!!old.enabled || Object.keys(old.profiles ?? {}).length > 0);
    if (renamed) mine.showRenameNotice = true;
    if (dropped.length || renamed) SettingsStore.markAsChanged();
}

try {
    moveSettings();
} catch (e) {
    logger.error("Couldn't move the stream farm's settings over", e);
}

const RENAME_NOTICE = "StreamTimeFarmer is now StreamIdler. Discord only counts streaming that really happens now, so Add Streaming Time was removed. The stream farm still works and counts in real time.";
const OLD_COPY_NOTICE = "An old copy of StreamTimeFarmer is still installed. Delete its folder.";

let active = false;
let startRun = 0;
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

// Add Streaming Time is gone. A job it left running had switched the farm to Call for its account, and stopping the
// job switched that back, so that's done here before its saved data is deleted. Once per page load is enough.
// The farm only starts after this, so a leftover job can't make it call or join for a moment first.
const ADD_TIME_JOB = "AddStreamTime_job";
const ADD_TIME_KEYS = [ADD_TIME_JOB, "AddStreamTime_report", "AddStreamTime_log", "AddStreamTime_scheduler", "StreamBoost_ledger"];
const ROLES: readonly StreamRole[] = ["off", "streamer", "viewer"];
let addTimeCleared = false;

function restoreRoleBefore(userId: string, roleBefore: StreamRole) {
    if (roleBefore === "streamer" || profileFor(userId).role !== "streamer") return;
    updateProfileFor(userId, { role: roleBefore });
    logger.info("Put the farm back the way it was before the Add Streaming Time job");
}

async function clearAddTime() {
    if (addTimeCleared) return;
    addTimeCleared = true;
    try {
        const job = await DataStore.get(ADD_TIME_JOB);
        if (job && typeof job.userId === "string" && job.userId && ROLES.includes(job.roleBefore)) restoreRoleBefore(job.userId, job.roleBefore);
        await DataStore.delMany(ADD_TIME_KEYS);
    } catch (e) {
        addTimeCleared = false;
        logger.error("Couldn't clear what Add Streaming Time left behind", e);
    }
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
    description: "Streams a small hidden window to a second account of yours, logged in right inside Discord, so your Streaming badge counts the time it's really watched. Discord counts it as it happens: an hour watched is an hour on the badge.",
    tags: ["Voice", "Fun"],
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    settings,

    // Read by the streaming Discord when this one runs as its second account.
    streamFarmStatus: () => streamStatus(),
    configureStreamFarm: (patch: Partial<StreamProfile>) => changeStreamProfile(patch),
    trackingState,
    allowTracking,

    start() {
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
        const run = ++startRun;
        void clearAddTime().finally(() => {
            if (!active || run !== startRun) return;
            startStreamFarm();
            syncQuietSecondAccount();
            startSecondAccount();
        });
        mountCallWidget();
        if (settings.store.afkMode) enterAfk();
        startKeepAwake();
        if (settings.store.showRenameNotice) {
            settings.store.showRenameNotice = false;
            showNotice(RENAME_NOTICE, "default", NAME, true);
        }
    },

    stop() {
        active = false;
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
