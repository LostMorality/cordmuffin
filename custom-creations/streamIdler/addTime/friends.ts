/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { findByCodeLazy, findStoreLazy } from "@webpack";
import { FluxDispatcher, SelectedChannelStore } from "@webpack/common";

import { settings } from "..";
import { currentUserId } from "../profile";

// Friends mode: Add Streaming Time also works on a Go Live the user started themselves in any call, while
// someone else watches it. No farm window and no second account are needed.

const logger = new Logger("AddStreamTime");

interface AppStream { streamType: string; guildId: string | null; channelId: string; ownerId: string; state?: string; }

const ApplicationStreamingStore: {
    getCurrentUserActiveStream(): AppStream | null;
    getViewerIds(stream: AppStream): string[];
} = findStoreLazy("ApplicationStreamingStore");
const stopStream: (streamKey: string, canShowFeedback?: boolean) => void = findByCodeLazy('type:"STREAM_STOP",streamKey');
// Discord's own Go Live start: (guildId, channelId, options). Its Go Live window ends in this same call.
const startStream: (guildId: string | null, channelId: string, options: Record<string, unknown>) => void = findByCodeLazy('type:"STREAM_START"');

export type RestartMode = "quick" | "ask";

export const friendsOn = () => !!settings.store.addTimeFriends;
export const restartMode = (): RestartMode => settings.store.friendsRestart === "quick" ? "quick" : "ask";

export const streamKey = (s: AppStream) => s.guildId
    ? `${s.streamType}:${s.guildId}:${s.channelId}:${s.ownerId}`
    : `${s.streamType}:${s.channelId}:${s.ownerId}`;

const isLive = (s: AppStream | null): s is AppStream => s != null && s.state !== "FAILED" && s.state !== "ENDED";

// The user's own Go Live in the call they're in, or null.
export function ownCallStream(me = currentUserId()): AppStream | null {
    const s = ApplicationStreamingStore.getCurrentUserActiveStream();
    if (!me || !isLive(s) || s.ownerId !== me) return null;
    return s.channelId === SelectedChannelStore.getVoiceChannelId() ? s : null;
}

export function friendViewers(s: AppStream, me = currentUserId()) {
    try {
        return ApplicationStreamingStore.getViewerIds(s).filter(id => id !== me).length;
    } catch {
        return 0;
    }
}

// What the user picked in Go Live, so a restart brings back the same screen, window or game. Discord sends either a
// game's pid or a capture source id, plus the sound choice; the farm's own starts land here too and are told apart
// by the caller, which only restarts when the farm isn't the one streaming.
interface StartInfo { guildId: string | null; channelId: string; options: Record<string, unknown>; at: number; }
const KEPT = ["pid", "sourceId", "sourceName", "sourceIcon", "sourcePid", "audioSourceId", "sound", "previewDisabled"];
let lastStart: StartInfo | null = null;

function onStreamStart(a: any) {
    try {
        if (typeof a?.channelId !== "string") return;
        const options: Record<string, unknown> = {};
        for (const k of KEPT) if (a[k] !== undefined) options[k] = a[k];
        if (options.pid == null && options.sourceId == null) return;
        lastStart = { guildId: a.guildId ?? null, channelId: a.channelId, options, at: Date.now() };
    } catch (e) {
        logger.error("Couldn't note the Go Live source", e);
    }
}

// When the current stream was first seen live, and the last time a stream of the user's own was seen live in their
// call with a friend watching (for telling the user's own stream's report apart from anything else).
let liveKey = "";
let liveSince = 0;
let friendSeenAt = 0;

export function noteFriendsStream(now = Date.now(), farmHere = false) {
    const s = farmHere ? null : ownCallStream();
    if (!s) {
        liveKey = "";
        liveSince = 0;
        clearSchedule();
        return;
    }
    const key = streamKey(s);
    if (key !== liveKey) {
        liveKey = key;
        liveSince = now;
        dismissedFor = "";
    }
    if (friendViewers(s) > 0) friendSeenAt = now;
}

export const friendsLiveSince = () => liveSince;
export const friendSeenSince = (t: number) => friendSeenAt >= t;

// A stream's session: the key alone is the same after a restart in the same call.
const sessionId = () => liveKey ? `${liveKey}@${liveSince}` : "";

// Prompt state for "Never interrupt": dismissed for the Go Live it was shown on, or a restart at a set time.
let dismissedFor = "";
let scheduledAt = 0;
let restarting = false;
// The Go Live a quick restart already failed on, so it isn't tried again every tick.
let failedFor = "";
let failedWhy = "";
const listeners = new Set<() => void>();

const emit = () => listeners.forEach(l => {
    try {
        l();
    } catch (e) {
        logger.error("Restart prompt listener failed", e);
    }
});

export function onPrompt(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

export const promptDismissed = () => dismissedFor !== "" && dismissedFor === sessionId();
export const scheduledFor = () => scheduledAt;
export const isRestarting = () => restarting;
export const quickFailed = () => restartMode() === "quick" && failedFor !== "" && failedFor === sessionId() ? failedWhy : "";

// The "needs a restart" notification goes out once per Go Live, not every time the friend clicks Watch again.
let notifiedFor = "";
export function claimPromptNotice() {
    const id = sessionId();
    if (!id || notifiedFor === id) return false;
    notifiedFor = id;
    return true;
}

export function dismissPrompt() {
    dismissedFor = sessionId();
    scheduledAt = 0;
    emit();
}

export function scheduleRestart(at: number) {
    scheduledAt = at;
    dismissedFor = "";
    emit();
}

export function clearSchedule() {
    if (!scheduledAt) return;
    scheduledAt = 0;
    emit();
}

export const restartDue = (now = Date.now()) => scheduledAt > 0 && now >= scheduledAt;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(check: () => boolean, ms: number) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (check()) return true;
        await sleep(250);
    }
    return check();
}

// Ends the user's own Go Live and starts it again with the same source and sound. The stream that ended sends
// Discord its report on the way out, which is what's kept for the next hours. Returns why it failed, "" when the
// stream is back.
let restartedAt = 0;
export const lastRestartAt = () => restartedAt;

export async function restartOwnStream(onStopped?: (stoppedAt: number) => void): Promise<string> {
    if (restarting) return "A restart is already running.";
    const me = currentUserId();
    const s = ownCallStream(me);
    if (!s) return "You're not live in a call.";
    const start = lastStart;
    if (!start || start.channelId !== s.channelId)
        return "Couldn't tell what you're streaming. Stop and start Go Live yourself once, then it can restart it.";
    restarting = true;
    scheduledAt = 0;
    emit();
    try {
        const stoppedAt = Date.now();
        stopStream(streamKey(s), false);
        const gone = await waitFor(() => ownCallStream(me) == null, 8000);
        if (!gone) return "Your stream didn't stop.";
        // Booked only once the stream has really ended, with the time the stop was sent.
        try {
            onStopped?.(stoppedAt);
        } catch (e) {
            logger.error("Restart bookkeeping failed", e);
        }
        // The new stream has the same key in the same call, so it's marked as a new one here.
        noteFriendsStream(Date.now());
        // Discord tears the old stream down in steps after it leaves the store.
        await sleep(1500);
        if (SelectedChannelStore.getVoiceChannelId() !== start.channelId) return "You left the call, so the stream wasn't started again.";
        startStream(start.guildId, start.channelId, { ...start.options });
        const back = await waitFor(() => ownCallStream(me) != null, 15_000);
        if (!back) return "Go Live didn't come back. Start it again yourself.";
        restartedAt = Date.now();
        logger.info("Restarted the user's own stream for a fresh report");
        return "";
    } catch (e) {
        logger.error("Couldn't restart the stream", e);
        return "Couldn't restart the stream.";
    } finally {
        restarting = false;
        noteFriendsStream();
        emit();
    }
}

export function noteQuickFailure(why: string) {
    failedFor = sessionId();
    failedWhy = why;
    emit();
}

export function startFriends() {
    lastStart = null;
    FluxDispatcher.subscribe("STREAM_START", onStreamStart);
}

export function stopFriends() {
    FluxDispatcher.unsubscribe("STREAM_START", onStreamStart);
    // A Go Live started while the plugin was off isn't seen, so the old source must not be reused.
    lastStart = null;
    notifiedFor = "";
    liveKey = "";
    liveSince = 0;
    scheduledAt = 0;
    dismissedFor = "";
    failedFor = "";
    failedWhy = "";
    emit();
}
