/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { Logger } from "@utils/Logger";
import { relaunch } from "@utils/native";
import { canonicalizeMatch } from "@utils/patches";
import definePlugin, { OptionType, type PluginNative } from "@utils/types";
import { findByCodeLazy, wreq } from "@webpack";
import { Alerts, ApplicationStreamingStore, SelectedChannelStore, showToast, useEffect, useState } from "@webpack/common";

import type { ScreenReport, ShaderStatus } from "./native";

const Native = VencordNative.pluginHelpers.HDRStreamFix as PluginNative<typeof import("./native")> | undefined;
const logger = new Logger("HDRStreamFix");

type HdrCaptureMode = "never" | "always" | "permittedDevicesOnly";
const MODES: readonly HdrCaptureMode[] = ["never", "always", "permittedDevicesOnly"];

const PATCH_FIND = '"2026-02-go-live-hdr"';
const PATCH_MATCH = /return (function\(\i\)\{let\{location:\i\}=\i;return \i\.getConfig\(\{location:\i\}\)\}\(\{location:(\i)\}\)\.hdrCaptureMode)/;
const PATCH_BROKEN = "Discord changed something, so this fix cannot work right now. It needs an update.";
const PATCH_UNSURE = "Could not confirm yet that the fix is hooked into Discord. Share your screen once, then open this page again.";

let lastLogged: string | undefined;
let patchSeen = false;
let patchFound = false;
let startRun = 0;
// The settings that were last written into Discord's files. null until start() has run.
let appliedKey: string | null = null;

const fallbackToast = findByCodeLazy("currentToastMap.get(", "toastKey");

function toast(text: string, variant: "default" | "critical" = "critical") {
    try {
        showToast({ text, variant });
        return;
    } catch { /* Equicord's lookup broke with a Discord update; try our own */ }
    try {
        fallbackToast({ text, variant });
    } catch { /* no toast available; the settings page still shows it */ }
}

// The patcher only logs a warning when a patch misses, so check the module's code against the same match ourselves.
// null means Discord's code for this was not found at all (gone, or not loaded yet).
function patchWorks(): boolean | null {
    if (patchSeen || patchFound) return true;
    try {
        for (const id in wreq.m) {
            const code = String(wreq.m[id]);
            if (!code.includes(PATCH_FIND)) continue;
            patchFound = canonicalizeMatch(PATCH_MATCH).test(code);
            return patchFound;
        }
    } catch (e) {
        logger.error("Could not check the HDR capture patch", e);
    }
    return null;
}

function fixIsOff(): boolean {
    return settings.store.mode === "discord";
}

function matchIsOff(): boolean {
    return settings.store.mode === "discord" || !settings.store.accurateShader;
}

function bakedKey(): string {
    const { mode, accurateShader, brightness, highlights } = settings.store;
    return [mode === "discord", accurateShader, brightness, highlights].join("|");
}

// Compares Discord's files now with what this Discord process loaded when it started.
function needsRestart(now: ShaderStatus | null) {
    const was = now?.loadedAtStartup;
    if (!now || !was) return false;
    if (now.state !== "patched" && now.state !== "original") return false;
    if (now.state !== was.state) return true;
    // A Discord update swapped the file after this session loaded the old one.
    if (now.replaced && now.state === "patched") return true;
    return now.state === "patched" && now.fingerprint !== was.fingerprint;
}

function inCallOrStreaming() {
    try {
        return !!SelectedChannelStore.getVoiceChannelId() || !!ApplicationStreamingStore.getCurrentUserActiveStream();
    } catch {
        return false;
    }
}

function restart() {
    if (!inCallOrStreaming()) return relaunch();
    Alerts.show({
        title: "Restart Discord?",
        body: "You are in a call. Restarting ends the call and any stream you are sharing.",
        confirmText: "Restart",
        cancelText: "Not now",
        onConfirm: relaunch
    });
}

const nits = (n: number | null) => n == null ? "unknown" : `${Math.round(n)} nits`;

function screenLine(s: ScreenReport, index: number): string {
    const name = s.name || `Screen ${index + 1}`;
    const gpu = s.gpu ? ` (on ${s.gpu})` : "";
    if (s.role === "sdr" || (s.hdr === false && s.hdrSupported !== true))
        return `${name}${gpu}: no HDR. Streams from it already look right, nothing to fix.`;
    if (!s.sdrWhite)
        return `${name}${gpu}: HDR ${s.hdr ? "on" : "off"}, but Windows did not say how bright normal white is, so it gets the default.`;
    const levels = `normal white ${nits(s.sdrWhite)}, brightest ${nits(s.maxLum)}${s.bits ? `, ${s.bits}-bit` : ""}`;
    const state = s.hdr === false ? "HDR off right now" : "HDR on";
    const tail = s.role === "ambiguous"
        ? s.maxLum
            ? " Its brightest level is too close to another screen's for Discord to tell them apart, so it uses the first screen's settings."
            : " Windows did not say how bright it gets, so it uses the first screen's settings."
        : s.role === "unused" ? " More than four HDR screens, so it uses the first screen's settings." : "";
    return `${name}${gpu}: ${state}, ${levels}.${tail}`;
}

function describe(status: ShaderStatus | null, failed: boolean, patch: boolean | null, dirty: boolean): string[] {
    if (!Native || !navigator.platform.startsWith("Win")) return ["This fix only works in the Discord desktop app on Windows."];
    if (failed) return ["Could not check Discord's files. Close this page and open it again."];
    if (!status) return ["Checking..."];

    const { mode, brightness } = settings.store;
    const lines: string[] = [];
    if (status.error) lines.push(`Could not apply the colour fix: ${status.error}`);

    if (patch === false && mode !== "discord") {
        lines.push(PATCH_BROKEN);
    } else if (status.state === "patched") {
        lines.push(needsRestart(status)
            ? "The colour fix is ready. It starts working after Discord restarts."
            : "The colour fix is on. Your stream is made to look like your screen.");
    } else if (status.state === "original") {
        lines.push(mode === "discord"
            ? "The colour fix is off. Discord's own look is used (brighter shadows, stronger colours)."
            : "Match my screen is off. Discord's own look is used (brighter shadows, stronger colours).");
    } else if (status.state === "missing") {
        lines.push("Could not find Discord's voice files, so the colour fix cannot be used.");
    } else {
        lines.push("This Discord version is not supported yet, so nothing was changed.");
    }

    if (patch === null && mode !== "discord") lines.push(PATCH_UNSURE);

    if (dirty) {
        lines.push(appliedKey === ""
            ? "The colour fix could not be set up when Discord started. Press Apply to try again."
            : "You changed settings. Press Apply to use them.");
        return lines;
    }

    if (status.source === "log") lines.push("Windows could not be asked about your screens, so the levels Discord logged are used.");
    if (status.source === "none" || status.fallback) {
        lines.push(status.screens.length && status.screens.every(s => s.role === "sdr")
            ? "None of your screens use HDR, so streams already look right. The fix only matters on HDR screens."
            : "Your screens' brightness levels are unknown, so Discord's own brightness is used (only the colours are fixed). Press Check screens again.");
    }
    if (status.probeError && status.source !== "windows") lines.push(`Windows said: ${status.probeError}`);

    if (status.state === "patched" && Math.round(brightness) !== 100)
        lines.push(`Stream brightness is set to ${Math.round(brightness)}%, so the stream is ${brightness > 100 ? "brighter" : "darker"} than your screen on purpose.`);
    if (status.hdrOn === false && !status.fallback)
        lines.push("HDR is off in Windows right now. The fix only does something while HDR is on (Settings, System, Display, Use HDR).");

    status.screens.forEach((s, i) => lines.push(screenLine(s, i)));
    if (status.screens.some(s => s.role === "matched"))
        lines.push("Each HDR screen gets its own settings. The one you share is picked automatically.");
    lines.push("Moved the Windows SDR brightness slider, or a laptop's brightness? Press Check screens again.");
    lines.push("How it works: the plugin reads each monitor's brightness levels from Windows and converts the stream with them, so viewers see what you see. Viewers still get a normal stream; nothing changes on their side.");

    return lines;
}

function ShaderStatusRow() {
    const [status, setStatus] = useState<ShaderStatus | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [patch] = useState(patchWorks);
    settings.use(["accurateShader", "brightness", "highlights", "mode"]);

    useEffect(() => {
        if (!Native) return;
        let alive = true;
        Native.getShaderStatus().then(
            s => alive && setStatus(s),
            e => {
                logger.error(e);
                if (alive) setFailed(true);
            }
        );
        return () => { alive = false; };
    }, []);

    const dirty = appliedKey !== null && bakedKey() !== appliedKey;

    async function run(job: () => Promise<ShaderStatus>) {
        const key = bakedKey();
        setBusy(true);
        try {
            const now = await job();
            if (now.error) logger.error(now.error);
            appliedKey = now.settingsKey ?? key;
            setFailed(false);
            setStatus(now);
        } catch (e) {
            logger.error(e);
            setFailed(true);
        } finally {
            setBusy(false);
        }
    }

    const apply = () => Native && run(() => Native.syncShader());
    const rescan = () => Native && run(() => Native.rescanScreens());

    return (
        <div>
            {describe(status, failed, patch, dirty).map((line, i) => (
                <Paragraph key={`${i}:${line}`} style={i ? { marginTop: 6 } : undefined}>{line}</Paragraph>
            ))}
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                {dirty ? (
                    <Button size="small" disabled={busy} onClick={apply}>
                        {busy ? "Applying..." : "Apply"}
                    </Button>
                ) : needsRestart(status) && (
                    <Button size="small" onClick={restart}>Restart Discord</Button>
                )}
                {Native && status && !dirty && (
                    <Button size="small" variant="secondary" disabled={busy} onClick={rescan}>
                        {busy ? "Checking..." : "Check screens again"}
                    </Button>
                )}
            </div>
        </div>
    );
}

const settings = definePluginSettings({
    mode: {
        type: OptionType.SELECT,
        displayName: "HDR screen sharing",
        description: "What to do when you share a screen that has HDR turned on.",
        options: [
            { label: "Fix the colours (recommended)", value: "always", default: true },
            { label: "Fix the colours only on graphics cards Discord supports", value: "permittedDevicesOnly" },
            { label: "Don't change anything", value: "discord" }
        ]
    },
    accurateShader: {
        type: OptionType.BOOLEAN,
        displayName: "Match my screen",
        description: "Make the stream look exactly like your screen, using the brightness Windows uses for each of your monitors. Without this, Discord brightens dark areas and strengthens colours.",
        default: true,
        disabled: fixIsOff
    },
    brightness: {
        type: OptionType.SLIDER,
        displayName: "Stream brightness",
        description: "100% is exactly your screen. Only change it if you want the stream brighter or darker on purpose.",
        markers: [50, 75, 100, 125, 150, 200],
        default: 100,
        stickToMarkers: false,
        disabled: matchIsOff
    },
    highlights: {
        type: OptionType.SELECT,
        displayName: "Bright highlights",
        description: "Streams can't be brighter than normal white. This sets how brighter spots are squeezed in. Only matters on monitors that are brighter than their normal white.",
        options: [
            { label: "Off: match the screen exactly (recommended)", value: 1, default: true },
            { label: "More detail in bright areas (whites slightly dimmer)", value: 0.6 },
            { label: "Balanced", value: 0.75 },
            { label: "Punchier", value: 0.9 }
        ],
        disabled: matchIsOff
    },
    clips: {
        type: OptionType.BOOLEAN,
        displayName: "Clips too",
        description: "Also fix the colours in Discord Clips recordings.",
        default: true,
        disabled: fixIsOff
    },
    status: {
        type: OptionType.COMPONENT,
        component: ShaderStatusRow
    }
});

export default definePlugin({
    name: "HDRStreamFix",
    description: "Makes screenshares from Windows HDR screens look exactly like your screen: no washed-out, too-bright or oversaturated colours. Tunes itself to each of your monitors.",
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    tags: ["Media", "Voice"],
    settings,

    patches: [
        {
            find: PATCH_FIND,
            replacement: {
                match: PATCH_MATCH,
                replace: "return $self.resolveMode($1,$2)"
            }
        }
    ],

    async start() {
        const run = ++startRun;
        if (!Native) return;

        const key = bakedKey();
        let now: ShaderStatus;
        try {
            now = await Native.syncShader();
        } catch (e) {
            logger.error(e);
            // Empty key: the settings page offers Apply so it can be tried again.
            appliedKey = "";
            return;
        }
        if (run !== startRun) return;
        // The settings may have changed while this waited for Windows.
        appliedKey = now.settingsKey ?? key;

        try {
            if (settings.store.mode !== "discord" && patchWorks() === false) {
                logger.warn(PATCH_BROKEN);
                toast(`HDRStreamFix: ${PATCH_BROKEN}`);
            }
            if (now.error) {
                logger.error(now.error);
                toast(`HDRStreamFix could not apply the colour fix: ${now.error}`);
            } else if (needsRestart(now)) {
                const inCall = inCallOrStreaming();
                Alerts.show({
                    title: "HDRStreamFix",
                    body: "The colour fix was updated. Restart Discord so your next stream uses it."
                        + (inCall ? " You are in a call right now. Restarting ends the call and any stream you are sharing." : ""),
                    confirmText: inCall ? "Restart anyway" : "Restart now",
                    cancelText: "Later",
                    onConfirm: relaunch
                });
            }
        } catch (e) {
            logger.error(e);
        }
    },

    async stop() {
        // Bumping the counter makes a start() that is still waiting give up instead of reporting stale results.
        startRun++;
        appliedKey = null;
        try {
            await Native?.syncShader(true);
        } catch (e) {
            logger.error(e);
        }
    },

    resolveMode(discordMode: HdrCaptureMode, location: unknown): HdrCaptureMode {
        patchSeen = true;
        const { mode, clips } = settings.store;
        const isClips = typeof location === "string" && /clips/i.test(location);
        const result = mode === "discord" || (isClips && !clips) || !MODES.includes(mode as HdrCaptureMode)
            ? discordMode
            : mode as HdrCaptureMode;

        const line = `${location}: ${discordMode} -> ${result}`;
        if (line !== lastLogged) {
            lastLogged = line;
            logger.info(`HDR capture mode for ${line}`);
        }
        return result;
    }
});
