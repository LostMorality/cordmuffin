/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { useForceUpdater } from "@utils/react";
import { ChannelType } from "@vencord/discord-types/enums";
import { AuthenticationStore, ChannelStore, useEffect, UserStore, VoiceStateStore } from "@webpack/common";

import { Fake, FAKES, settings } from "./settings";

const logger = new Logger("Smokescreen");

interface VoiceState {
    guildId?: string | null;
    channelId?: string | null;
}

interface GatewaySocket {
    isSessionEstablished(): boolean;
    voiceStateUpdate(state: VoiceState): void;
}

let active: readonly Fake[] = [];
let lastSent: { socket: GatewaySocket; state: VoiceState; } | null = null;
let answered = true;
const listeners = new Set<() => void>();

export const isFaking = (fake: Fake) => active.includes(fake);

export function useActiveFakes() {
    const update = useForceUpdater();
    useEffect(() => {
        listeners.add(update);
        return () => void listeners.delete(update);
    }, []);
    return active;
}

export function remember(socket: GatewaySocket, state: VoiceState) {
    lastSent = { socket, state };
    answered = false;
}

export function onVoiceStates({ voiceStates }: { voiceStates: { userId: string; }[]; }) {
    const userId = UserStore.getCurrentUser()?.id;
    if (voiceStates.some(state => state.userId === userId)) answered = true;
}

export function outgoing(fake: Fake, real: boolean, channelId: string | null) {
    if (real || channelId == null || !isFaking(fake)) return real;
    // On a stage, a camera needs stream details a fake one doesn't have, and a stage whose only speaker looks muted
    // starts playing its waiting music.
    return fake === "deafen" || ChannelStore.getChannel(channelId)?.type !== ChannelType.GUILD_STAGE_VOICE;
}

function resend() {
    if (!lastSent) return;
    const { socket, state } = lastSent;

    // Joining, switching or leaving is still on its way, so the store would name the old channel.
    if (!answered) {
        if (state.channelId && socket.isSessionEstablished()) socket.voiceStateUpdate(state);
        return;
    }

    try {
        // Where this device is now: a moderator can have moved it since, and a call that went on to another device
        // must not be pulled back here.
        const user = UserStore.getCurrentUser();
        const channelId = user && VoiceStateStore.getVoiceStateForSession(user.id, AuthenticationStore.getSessionId())?.channelId;
        if (!channelId || !socket.isSessionEstablished()) return;

        socket.voiceStateUpdate({ ...state, channelId, guildId: ChannelStore.getChannel(channelId)?.guild_id ?? null });
    } catch (e) {
        logger.error("Couldn't update the call", e);
    }
}

function setActive(next: readonly Fake[]) {
    active = next;
    resend();
    listeners.forEach(update => update());
}

export function toggleAll() {
    if (active.length) return setActive([]);
    const picks = FAKES.filter(fake => settings.store.lastUsed.includes(fake));
    setActive(picks.length ? picks : ["mute", "deafen"]);
}

export function toggleFake(fake: Fake) {
    const next = FAKES.filter(f => isFaking(f) !== (f === fake));
    if (next.length) settings.store.lastUsed = next;
    setActive(next);
}

export function clearFakes() {
    if (active.length) setActive([]);
}

export function forgetAccount() {
    lastSent = null;
    clearFakes();
}
