/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { GuildStore, showToast, StickersStore, useEffect, useReducer, UserStore } from "@webpack/common";

import { AbortedError, createGuild, ErrorCodes, fetchGuildStickers, isAbortError, logger, parseHttpError, postEmoji, postSticker, prepareEmoji, prepareSticker, sleep, withRateLimit } from "./api";
import type { CloneOptions, DestinationChoice, Expression, ExpressionKind, JobState, LogStatus, SlotCounts } from "./types";
import { freeSlots, getExistingNames, getGuildSlots, NEW_GUILD_SLOTS, sanitizeServerName, slotKindOf, uploadNameOf } from "./utils";

const MAX_LOG_ENTRIES = 500;
const CREATED_CHECKS = 5;

interface Destination {
    guildId: string;
    name: string;
    created: boolean;
    free: SlotCounts;
    names: Record<ExpressionKind, Set<string>>;
}

type Listener = () => void;

/** Ends the whole clone instead of failing one item. */
class StopError extends Error { }

export class CloneJob {
    state: JobState;

    private readonly listeners = new Set<Listener>();
    private readonly controller = new AbortController();
    private readonly destinations: Destination[] = [];
    private logSeq = 0;
    private overflowCreated = 0;
    private overflowStopped = false;
    private readonly userId = UserStore.getCurrentUser()?.id;

    constructor(
        private readonly items: Expression[],
        private readonly target: DestinationChoice,
        private readonly options: CloneOptions
    ) {
        this.state = {
            status: "running",
            total: items.length,
            processed: 0,
            succeeded: 0,
            skipped: 0,
            failed: 0,
            current: null,
            waitingUntil: null,
            destinations: [],
            log: [],
            startedAt: Date.now(),
            finishedAt: null,
            fatal: null
        };
    }

    get isRunning() {
        return this.state.status === "running";
    }

    subscribe(listener: Listener) {
        this.listeners.add(listener);
        return () => void this.listeners.delete(listener);
    }

    cancel() {
        this.controller.abort();
    }

    private update(patch: Partial<JobState>) {
        this.state = { ...this.state, ...patch };
        for (const l of this.listeners) {
            try { l(); } catch (e) { logger.error("Listener failed", e); }
        }
    }

    private log(status: LogStatus, message: string, item: Expression | null = null) {
        const entry = { id: this.logSeq++, status, message, item, at: Date.now() };
        const log = this.state.log.length >= MAX_LOG_ENTRIES
            ? [...this.state.log.slice(-(MAX_LOG_ENTRIES - 1)), entry]
            : [...this.state.log, entry];

        const counters: Partial<JobState> = {};
        if (status === "success") counters.succeeded = this.state.succeeded + 1;
        else if (status === "skipped") counters.skipped = this.state.skipped + 1;
        else if (status === "failed") counters.failed = this.state.failed + 1;

        this.update({ log, ...counters });
    }

    private setWaiting = (until: number | null) => this.update({ waitingUntil: until });

    private addDestination(dest: Destination) {
        this.destinations.push(dest);
        this.update({
            destinations: [...this.state.destinations, { id: dest.guildId, name: dest.name, created: dest.created }]
        });
    }

    // Uploads and new servers always belong to the account that started the clone.
    private request<T>(send: () => Promise<T>) {
        const { signal } = this.controller;
        return withRateLimit(() => {
            if (UserStore.getCurrentUser()?.id !== this.userId) {
                this.cancel();
                throw new AbortedError();
            }
            return send();
        }, signal, this.setWaiting);
    }

    private async createDestination(name: string) {
        const cleanName = sanitizeServerName(name) || "Expression Vault";

        this.log("info", `Creating server "${cleanName}"…`);
        const before = new Set(Object.keys(GuildStore.getGuilds()));
        const guild = await this.request(() => createGuild(cleanName)).catch(async e => {
            const { status } = parseHttpError(e);
            if (isAbortError(e) || (status != null && status < 500)) throw e;

            const made = await this.findCreated(cleanName, before);
            if (made) return made;
            throw e;
        });

        const dest: Destination = {
            guildId: guild.id,
            name: guild.name,
            created: true,
            free: { ...NEW_GUILD_SLOTS },
            names: { emoji: new Set(), sticker: new Set() }
        };

        this.addDestination(dest);
        this.log("info", `Created server "${guild.name}"`);
        return dest;
    }

    /** The server can exist even though the answer got lost. Asking again would make a second one. */
    private async findCreated(name: string, before: Set<string>) {
        for (let check = 0; check < CREATED_CHECKS; check++) {
            await sleep(1000, this.controller.signal);
            const made = Object.values(GuildStore.getGuilds())
                .find(g => !before.has(g.id) && g.ownerId === this.userId && g.name === name);
            if (made) return made;
        }
    }

    private overflowName(index: number) {
        const base = sanitizeServerName(this.options.overflowBaseName) || "Expression Vault";
        return index <= 1 ? base : `${base} ${index}`;
    }

    private async destinationFor(item: Expression) {
        const kind = slotKindOf(item);
        const existing = this.destinations.find(d => d.free[kind] > 0);
        if (existing) return existing;

        if (!this.options.overflow || this.overflowStopped || this.overflowCreated >= this.options.maxOverflowServers)
            return null;

        const index = this.overflowCreated + (this.target.mode === "create" ? 2 : 1);
        try {
            const dest = await this.createDestination(this.overflowName(index));
            this.overflowCreated++;
            return dest;
        } catch (e) {
            if (isAbortError(e)) throw e;

            // Later items may still fit in the servers there already are.
            logger.error("Couldn't create an extra server", e);
            this.overflowStopped = true;
            this.log("info", `No more extra servers: ${parseHttpError(e).message}`);
            return null;
        }
    }

    private isDuplicate(item: Expression, name: string) {
        const lower = name.toLowerCase();
        return this.destinations.find(d => d.names[item.kind].has(lower));
    }

    /** Whether anything was sent to Discord, so skipped items don't wait for the upload delay. */
    private async cloneOne(item: Expression) {
        const { signal } = this.controller;
        const kind = slotKindOf(item);
        const name = uploadNameOf(item);

        if (this.options.skipDuplicates) {
            const dup = this.isDuplicate(item, name);
            if (dup) {
                this.log("skipped", `"${name}" already exists in ${dup.name}`, item);
                return false;
            }
        }

        const payload = item.kind === "emoji"
            ? await prepareEmoji(item, name, signal)
            : await prepareSticker(item, name, signal);

        let sent = false;
        for (; ;) {
            const dest = await this.destinationFor(item);
            if (!dest) {
                this.log("skipped", `No free ${kind} slots left`, item);
                return sent;
            }
            sent = true;

            try {
                await this.request(() => item.kind === "emoji"
                    ? postEmoji(dest.guildId, payload as Awaited<ReturnType<typeof prepareEmoji>>)
                    : postSticker(dest.guildId, payload as FormData));

                dest.free[kind]--;
                dest.names[item.kind].add(name.toLowerCase());
                this.log("success", `Cloned to ${dest.name}`, item);
                return true;
            } catch (e) {
                if (isAbortError(e)) throw e;

                const info = parseHttpError(e);
                if (info.captcha) throw new StopError(info.message);

                switch (info.code) {
                    case ErrorCodes.MAX_EMOJIS:
                    case ErrorCodes.MAX_ANIMATED_EMOJIS:
                    case ErrorCodes.MAX_STICKERS:
                        dest.free[kind] = 0;
                        this.log("info", `${dest.name} is out of ${kind} slots`);
                        continue;
                    case ErrorCodes.MISSING_ACCESS:
                    case ErrorCodes.MISSING_PERMISSIONS:
                        throw new StopError(`You can't add expressions to ${dest.name} anymore`);
                }

                logger.error("Upload failed", item, e);
                this.log("failed", info.message, item);
                return true;
            }
        }
    }

    async run() {
        const { signal } = this.controller;

        try {
            if (this.target.mode === "existing") {
                const guild = GuildStore.getGuild(this.target.guildId);
                if (!guild) throw new Error("Destination server not found");

                const slots = getGuildSlots(guild);
                const names = getExistingNames(guild.id);
                if (!StickersStore.getStickersByGuildId(guild.id) && this.items.some(i => i.kind === "sticker")) {
                    const stickers = await this.request(() => fetchGuildStickers(guild.id));
                    slots.sticker.used = stickers.length;
                    names.sticker = new Set(stickers.map(s => s.name.toLowerCase()));
                }

                this.addDestination({
                    guildId: guild.id,
                    name: guild.name,
                    created: false,
                    free: freeSlots(slots),
                    names
                });
            } else {
                await this.createDestination(this.target.name);
            }

            for (let i = 0; i < this.items.length; i++) {
                if (signal.aborted) break;

                const item = this.items[i];
                this.update({ current: item });

                let sent = true;
                try {
                    sent = await this.cloneOne(item);
                } catch (e) {
                    if (isAbortError(e) || e instanceof StopError) throw e;

                    logger.error("Clone failed", item, e);
                    this.log("failed", parseHttpError(e).message, item);
                }

                this.update({ processed: this.state.processed + 1 });

                if (sent && this.options.delayMs > 0 && i < this.items.length - 1)
                    await sleep(this.options.delayMs, signal);
            }

            this.update({ status: signal.aborted ? "cancelled" : "done" });
        } catch (e) {
            if (isAbortError(e) || signal.aborted) {
                this.update({ status: "cancelled" });
            } else {
                const info = parseHttpError(e);
                logger.error("Clone job failed", e);
                this.log("failed", info.message);
                this.update({ status: "error", fatal: info.message });
            }
        } finally {
            this.update({ current: null, waitingUntil: null, finishedAt: Date.now() });
            this.toastResult();
        }
    }

    private toastResult() {
        const { status, succeeded, total, failed, skipped, fatal } = this.state;
        const tail = [failed && `${failed} failed`, skipped && `${skipped} skipped`].filter(Boolean).join(", ");
        const summary = `${succeeded}/${total} cloned${tail ? ` (${tail})` : ""}`;

        if (status === "error") showToast({ text: `Expression clone stopped: ${fatal}`, variant: "critical" });
        else if (status === "cancelled") showToast({ text: `Expression clone cancelled: ${summary}` });
        else showToast({ text: `Expression clone finished: ${summary}`, variant: failed ? "critical" : "success" });
    }
}

let activeJob: CloneJob | null = null;

export function getActiveJob() {
    return activeJob;
}

export function getRunningJob() {
    return activeJob?.isRunning ? activeJob : null;
}

export function startJob(items: Expression[], target: DestinationChoice, options: CloneOptions) {
    if (getRunningJob()) throw new Error("A clone is already running");

    const job = new CloneJob(items, target, options);
    activeJob = job;
    void job.run();
    return job;
}

export function cancelActiveJob() {
    activeJob?.cancel();
}

export function useJobState(job: CloneJob | null) {
    const [, forceUpdate] = useReducer((x: number) => x + 1, 0);

    useEffect(() => {
        if (!job) return;
        const unsubscribe = job.subscribe(forceUpdate);
        // It can have moved on between the render and now.
        forceUpdate();
        return unsubscribe;
    }, [job]);

    return job?.state ?? null;
}
