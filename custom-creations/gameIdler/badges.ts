/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { RestAPI, UserStore } from "@webpack/common";

import { settings } from ".";

const logger = new Logger("GameIdler");

const DAY_MS = 24 * 3_600_000;
const FORGET_AFTER_MS = 72 * 3_600_000;
// A rise seen this soon after the last look pins the update time closely enough to show.
const SEEN_WITHIN_MS = 3 * 3_600_000;
// Hours only count while games really run, so one daily update adds at most 24 h per game idled side by side;
// 240 h a day leaves room for ten at once. Games jump further only by what Add Games still has waiting.
// Anything past that, or any drop, is a bad reading (a glitch or a stale cache), not Discord's daily update.
const MAX_HOURS_PER_DAY = 240;
const MAX_GAMES_PER_DAY = 200;

export type BadgeKind = "time" | "variety";

const BADGE_IDS: Record<BadgeKind, number> = { time: 20, variety: 21 };

export interface Tier {
    name: string;
    threshold: number;
}

export interface BadgeProgress {
    current: number;
    tiers: Tier[];
}

export interface PendingCredit {
    at: number;
    hours: number;
    games: number;
    baseHours: number | null;
    baseGames: number | null;
}

// When Discord's daily badge update runs for this account, as minutes past midnight UTC.
export interface UpdateClock {
    minuteUtc: number;
    learnedAt: number;
}

export interface SeenBadges {
    hours: number | null;
    games: number | null;
    at: number;
}

export interface AccountBadges {
    pending: PendingCredit[];
    lastSeen: SeenBadges | null;
    updateClock: UpdateClock | null;
}

interface RawBadge {
    badge_id: number;
    progress?: { current: number; }[];
    tiers?: { name: string; requirements?: { threshold: number; }[]; }[];
    obtained_at?: string;
    tier_obtained_at?: Record<string, string>;
}

const minuteOfDay = (ms: number) => Math.floor(ms % DAY_MS / 60_000);

// Discord hands out new ranks during its daily update, so the newest rank's timestamp shows when that runs.
function learnFromRanks(raw: RawBadge[]) {
    const times = raw
        .filter(b => b.badge_id === BADGE_IDS.time || b.badge_id === BADGE_IDS.variety)
        .flatMap(b => [b.obtained_at, ...Object.values(b.tier_obtained_at ?? {})])
        .map(t => t ? Date.parse(t) : NaN)
        .filter(Number.isFinite);
    if (!times.length) return;
    const newest = Math.max(...times);
    const known = settings.store.updateClock;
    if (!known || newest > known.learnedAt) settings.store.updateClock = { minuteUtc: minuteOfDay(newest), learnedAt: newest };
}

// A reading that fails the check is only trusted once the next look shows exactly the same numbers again.
let doubted: { hours: number | null; games: number | null; } | null = null;
// Readings still waiting for that second look. They must not clear or add to the waiting list.
const unconfirmed = new WeakSet<Badges>();

function impossibleJump(last: SeenBadges, hours: number | null, games: number | null, now: number) {
    const days = Math.max(1, Math.ceil((now - last.at) / DAY_MS));
    const waitingGames = savedPending().reduce((sum, e) => sum + e.games, 0);
    const hoursRise = hours != null && last.hours != null ? hours - last.hours : 0;
    const gamesRise = games != null && last.games != null ? games - last.games : 0;
    return hoursRise < 0 || gamesRise < 0
        || hoursRise > MAX_HOURS_PER_DAY * days
        || gamesRise > MAX_GAMES_PER_DAY * days + waitingGames;
}

// A count that went up between two looks means the daily update ran in between.
function learnFromChange(result: Partial<Record<BadgeKind, BadgeProgress>>, now: number) {
    const hours = result.time?.current ?? null;
    const games = result.variety?.current ?? null;
    const last = settings.store.lastSeen;
    if (last && impossibleJump(last, hours, games, now)) {
        const confirmed = doubted?.hours === hours && doubted?.games === games;
        doubted = confirmed ? null : { hours, games };
        if (!confirmed) {
            unconfirmed.add(result);
            logger.warn("Ignoring a badge reading that jumped too far", { last, hours, games });
        }
        // Confirmed means the new numbers are real, but the jump still says nothing about when the update ran.
        if (confirmed) settings.store.lastSeen = { hours, games, at: now };
        return;
    }
    doubted = null;
    if (last && now - last.at <= SEEN_WITHIN_MS) {
        const rose = (hours != null && last.hours != null && hours > last.hours) || (games != null && last.games != null && games > last.games);
        const known = settings.store.updateClock;
        if (rose && (!known || last.at > known.learnedAt)) {
            const middle = Math.round((last.at + now) / 2);
            settings.store.updateClock = { minuteUtc: minuteOfDay(middle), learnedAt: middle };
        }
    }
    settings.store.lastSeen = { hours, games, at: now };
}

// The first daily update after `after`, or null while the time isn't known for this account.
export function nextUpdate(after: number) {
    const clock = settings.store.updateClock;
    if (!clock) return null;
    const dayStart = after - after % DAY_MS;
    const today = dayStart + clock.minuteUtc * 60_000;
    return today > after ? today : today + DAY_MS;
}

export async function loadBadges(): Promise<Partial<Record<BadgeKind, BadgeProgress>>> {
    const userId = UserStore.getCurrentUser()?.id;
    const { body } = await RestAPI.get({ url: `/users/${userId}/badges` });
    const raw = (body?.badges ?? []) as RawBadge[];
    const result: Partial<Record<BadgeKind, BadgeProgress>> = {};
    for (const kind of ["time", "variety"] as const) {
        const badge = raw.find(b => b.badge_id === BADGE_IDS[kind]);
        const current = badge?.progress?.[0]?.current;
        if (current == null || !badge?.tiers?.length) continue;
        result[kind] = {
            current,
            tiers: badge.tiers.map(t => ({ name: t.name, threshold: t.requirements?.[0]?.threshold ?? 0 })).sort((a, b) => a.threshold - b.threshold)
        };
    }
    // The account was switched while this was loading, so the numbers say nothing about the one signed in now.
    if (!userId || !isBadgeAccount(userId)) {
        unconfirmed.add(result);
        return result;
    }
    try {
        learnFromRanks(raw);
        learnFromChange(result, Date.now());
    } catch (e) {
        logger.error("Couldn't save when badges update", e);
    }
    return result;
}

export function tierFor(progress: BadgeProgress, value: number) {
    let index = -1;
    progress.tiers.forEach((t, i) => { if (value >= t.threshold) index = i; });
    return { tier: progress.tiers[index] ?? null, next: progress.tiers[index + 1] ?? null };
}

function isCounted(entry: PendingCredit, badges: Partial<Record<BadgeKind, BadgeProgress>>, kind: BadgeKind) {
    const base = kind === "time" ? entry.baseHours : entry.baseGames;
    const amount = kind === "time" ? Math.floor(entry.hours) : entry.games;
    const current = badges[kind]?.current;
    if (!amount) return true;
    if (unconfirmed.has(badges)) return false;
    return base != null && current != null && current >= base + amount;
}

// Items read through settings.store come back wrapped, and a wrapped item saved back breaks every later settings save.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export function savedPending(): PendingCredit[] {
    return settings.store.pending.map(e => ({ at: e.at, hours: e.hours, games: e.games, baseHours: e.baseHours, baseGames: e.baseGames }));
}

export const isBadgeAccount = (id: string) => settings.store.badgeAccount === id;

// Every account has its own badges, so the tracker's saved state is put away and brought back with it.
export function switchBadgeAccount(id: string) {
    const { store } = settings;
    if (!id || store.badgeAccount === id) return;
    doubted = null;
    // State saved before accounts were kept apart belongs to whoever is signed in now.
    if (store.badgeAccount) {
        const { [id]: mine, ...others }: Record<string, AccountBadges> = plain(store.otherAccounts);
        others[store.badgeAccount] = plain({ pending: savedPending(), lastSeen: store.lastSeen, updateClock: store.updateClock });
        store.otherAccounts = others;
        store.pending = mine?.pending ?? [];
        store.lastSeen = mine?.lastSeen ?? null;
        store.updateClock = mine?.updateClock ?? null;
    }
    store.badgeAccount = id;
}

type Badges = Partial<Record<BadgeKind, BadgeProgress>>;

function stillPending(saved: PendingCredit[], badges: Badges) {
    const now = Date.now();
    return saved.filter(e => now - e.at < FORGET_AFTER_MS && !(isCounted(e, badges, "time") && isCounted(e, badges, "variety")));
}

// Drops entries that expired or were counted. Kept apart from getPending so rendering never writes settings.
export function prunePending(badges: Badges) {
    const saved = savedPending();
    const kept = stillPending(saved, badges);
    if (kept.length !== saved.length) settings.store.pending = kept;
}

export function getPending(badges: Badges) {
    return summarize(stillPending(savedPending(), badges), badges);
}

function summarize(kept: PendingCredit[], badges: Badges) {
    return {
        hours: kept.reduce((sum, e) => sum + (isCounted(e, badges, "time") ? 0 : e.hours), 0),
        games: kept.reduce((sum, e) => sum + (isCounted(e, badges, "variety") ? 0 : e.games), 0),
        oldest: kept.length ? Math.min(...kept.map(e => e.at)) : null,
        newest: kept.length ? Math.max(...kept.map(e => e.at)) : null
    };
}

export function recordCredit(hours: number, games: number, reading: Badges | null, account: string) {
    if (hours <= 0 && games <= 0) return;
    if (!isBadgeAccount(account)) {
        const others: Record<string, AccountBadges> = plain(settings.store.otherAccounts);
        const saved = others[account];
        if (!saved) return;
        saved.pending.push({ at: Date.now(), hours, games, baseHours: null, baseGames: null });
        settings.store.otherAccounts = others;
        return;
    }
    const badges = reading && !unconfirmed.has(reading) ? reading : null;
    const kept = badges ? stillPending(savedPending(), badges) : savedPending();
    const pending = badges ? summarize(kept, badges) : null;
    settings.store.pending = [...kept, {
        at: Date.now(),
        hours,
        games,
        baseHours: hours > 0 && badges?.time && pending ? badges.time.current + Math.floor(pending.hours) : null,
        baseGames: badges?.variety && pending ? badges.variety.current + pending.games : null
    }];
}

export function formatWhen(ms: number) {
    return new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}
