/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings, Settings } from "@api/Settings";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import ErrorBoundary from "@components/ErrorBoundary";
import { Heading } from "@components/Heading";
import { Notice } from "@components/Notice";
import { Paragraph } from "@components/Paragraph";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, type PluginNative } from "@utils/types";
import type { Quest } from "@vencord/discord-types";
import { findByCodeLazy, findComponentByCodeLazy, findStoreLazy } from "@webpack";
import { ChannelStore, FluxDispatcher, GuildChannelStore, QuestStore, React, RestAPI, RunningGameStore, UserStore } from "@webpack/common";

import { notify } from "./notify";
import { showFreeNotice } from "./freeNotice";

const Native = VencordNative.pluginHelpers.QuestRunner as PluginNative<typeof import("./native")>;
const logger = new Logger("QuestRunner");

const reportVideoProgress: (questId: string, timestamp: number) => Promise<void> = findByCodeLazy(".QUESTS_VIDEO_PROGRESS(");
const sendHeartbeat: (opts: { questId: string; applicationId?: string; streamKey?: string; terminal?: boolean; }) => Promise<void> = findByCodeLazy(".QUESTS_HEARTBEAT(");
const enrollQuest: (questId: string, meta: Record<string, unknown>) => Promise<{ type: string; }> = findByCodeLazy('type:"QUESTS_ENROLL_BEGIN",');
const fetchProxyTicket: (appId: string) => Promise<string | { ticket?: string | null; } | null> = findByCodeLazy(".expiresAt>", ".ticket;");

const GameStore: { getDetectableGame(id: string): { name?: string; thirdPartySkus?: { distributor: string; id?: string; }[]; executables?: RawExecutable[]; } | null; } = findStoreLazy("GameStore");

// Recent activity on your profile is the "content inventory outbox": one entry per game, each with its own id.
// Discord's own ... menu on a card deletes that entry, and these are the two calls behind it.
const ContentInventoryOutboxStore: { getUserOutbox(id: string): { entries?: OutboxEntry[]; } | null; } = findStoreLazy("ContentInventoryOutboxStore");
const fetchOutbox: (id: string, signal?: AbortSignal) => Promise<{ entries?: OutboxEntry[]; } | null> = findByCodeLazy('"CONTENT_INVENTORY_FETCH_OUTBOX_START",userId');
const deleteOutboxEntry: (entry: OutboxEntry, userId: string, done?: () => void) => Promise<void> = findByCodeLazy('"CONTENT_INVENTORY_DELETE_OUTBOX_ENTRY_START"');

interface OutboxEntry {
    id: string;
    started_at?: string;
    extra?: { application_id?: string; game_name?: string; };
}

interface KeptGame {
    id: string;
    name: string;
}

// Discord's own button, so the quest card button looks like the one it replaces.
const DiscordButton = findComponentByCodeLazy<{
    text: string;
    size: string;
    variant: "primary" | "secondary";
    fullWidth?: boolean;
    disabled?: boolean;
    onClick(): void;
}>("BUTTON_LOADING_STARTED_LABEL)),");

const QUEST_HOME_DESKTOP = 11;
const HEARTBEAT_MS = 60_000;
const DETECT_TIMEOUT_MS = 120_000;
const LOST_TIMEOUT_MS = 90_000;
const RETRY_MS = 5 * 60_000;
const ENROLL_RETRY_MS = 30 * 60_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

type TaskType = "WATCH_VIDEO" | "WATCH_VIDEO_ON_MOBILE" | "PLAY_ON_DESKTOP" | "PLAY_ON_DESKTOP_V2" | "PLAY_ON_XBOX" | "PLAY_ON_PLAYSTATION"
    | "STREAM_ON_DESKTOP" | "PLAY_ACTIVITY" | "ACHIEVEMENT_IN_ACTIVITY" | "ACHIEVEMENT_IN_GAME";
type RunKind = "video" | "game" | "direct" | "achievement";

interface Task {
    type: TaskType;
    target: number;
    applications?: { id: string; }[];
}

interface Run {
    questId: string;
    name: string;
    kind: RunKind;
    task: Task;
    appIds: string[];
    appId?: string;
    note: string;
    abort: AbortController;
    progress: number;
    // When progress was last known; null while it isn't moving yet (a stand-in game not detected).
    progressAt: number | null;
    startedAt: number;
    // When the stand-in this run uses was started; a second quest for the same game shares the first one's.
    sessionAt: number;
    // The real game was already running, so its Recent activity entry is real play and is never cleared.
    realGame?: boolean;
    // No PC executable to run a stand-in for, so the game is reported straight to RunningGameStore.
    spoofed?: boolean;
    // Set by the heartbeat failure event; Discord's heartbeat call never rejects.
    beatError?: unknown;
}

// Dozens of looping reward videos on the Quests page make scrolling stutter; the still art behind each one shows instead.
const STILL_PREVIEWS_CSS = `
video[class*="questRewardTileAsset_"] { display: none !important; }
:is([class*="rewardPanel_"], [class*="taskRow_"]):hover video[class*="questRewardTileAsset_"] { display: block !important; }
`;
let stillPreviewsStyle: HTMLStyleElement | null = null;
function applyStillPreviews() {
    const on = started && settings.store.stillPreviews;
    if (on && !stillPreviewsStyle) {
        stillPreviewsStyle = document.createElement("style");
        stillPreviewsStyle.id = "questrunner-still-previews";
        stillPreviewsStyle.textContent = STILL_PREVIEWS_CSS;
        document.head.append(stillPreviewsStyle);
    } else if (!on && stillPreviewsStyle) {
        stillPreviewsStyle.remove();
        stillPreviewsStyle = null;
    }
}

const settings = definePluginSettings({
    status: {
        type: OptionType.COMPONENT,
        component: () => <StatusPanel />,
    },
    autoEnroll: {
        type: OptionType.BOOLEAN,
        description: "Accept new quests for you as soon as they appear. Quests you hid in Questify are skipped.",
        default: false,
        onChange: () => scheduleEvaluate(),
    },
    videos: {
        type: OptionType.BOOLEAN,
        description: "Finish video quests for you, in real time.",
        default: true,
        onChange: () => scheduleEvaluate(),
    },
    oneVideoAtATime: {
        type: OptionType.BOOLEAN,
        description: "Watch one video quest at a time, like a normal person would.",
        default: true,
        onChange: () => scheduleEvaluate(),
    },
    skipVideoPlayer: {
        type: OptionType.BOOLEAN,
        description: "Don't open Discord's video player when you start a video quest. QuestRunner watches it in the background, and the quest card shows the time left.",
        default: true,
    },
    cardButtons: {
        type: OptionType.BOOLEAN,
        description: "Put a Complete button on quest cards and the quest bar. Press it to finish that quest now, even kinds that are turned off below (activity, Xbox and PlayStation quests then use direct heartbeats). Press it again to stop.",
        default: true,
        restartNeeded: true,
    },
    games: {
        type: OptionType.BOOLEAN,
        description: "Finish play quests by running a tiny invisible stand-in game.",
        default: true,
        onChange: onPlaySettingChange,
    },
    oneGameAtATime: {
        type: OptionType.BOOLEAN,
        description: "Do play quests one at a time instead of all at once. Slower, but looks more like a normal person.",
        default: false,
        onChange: () => scheduleEvaluate(),
    },
    direct: {
        type: OptionType.BOOLEAN,
        description: "Also finish quests that have no game to run (play-an-activity, Xbox and PlayStation quests) by telling Discord directly. Riskier: this is the Questify way, which Discord can catch.",
        default: false,
        onChange: onPlaySettingChange,
    },
    achievements: {
        type: OptionType.BOOLEAN,
        description: "Finish activity achievement quests (the ones with a Launch Quest button) on their own. Gives the activity access to your account for a moment, then removes it.",
        default: false,
        onChange: () => scheduleEvaluate(),
    },
    clearActivity: {
        type: OptionType.BOOLEAN,
        description: "After a play quest finishes, take that game off Recent activity on your profile. Only the session the quest made: if the entry starts before the quest did, it stays, because Discord would take your real play time with it. Games in the list below are never touched.",
        default: false,
    },
    stillPreviews: {
        type: OptionType.BOOLEAN,
        description: "Show quest rewards as still pictures until you hover a card. The looping reward videos make the Quests page lag when you scroll.",
        default: true,
        onChange: applyStillPreviews,
    },
    keepPanel: {
        type: OptionType.COMPONENT,
        component: () => <KeepPanel />,
    },
    keepGames: {
        type: OptionType.CUSTOM,
        description: "Games kept on your profile, chosen in the list above.",
        hidden: true,
        default: [] as KeptGame[],
    },
});

interface GameLaunch {
    name: string;
    exe: string | null;
    args: string[];
}

const runs = new Map<string, Run>();
const failedAt = new Map<string, number>();
const enrollFailedAt = new Map<string, number>();
const unsupported = new Set<string>();
// Achievements the activity accepted; wait for Discord's completedAt instead of authorizing the activity again.
const achievementPosted = new Set<string>();
const toasted = new Set<string>();
const lastProblem = new Map<string, string>();
const appExeCache = new Map<string, GameLaunch>();
// Quests the user pressed Complete on (run even if that kind is off) and quests they pressed Stop on.
const forced = new Set<string>();
const paused = new Set<string>();
// Video quests whose player we skipped while Discord was still accepting them, waiting to hear how that went.
const pendingVideos = new Map<string, ReturnType<typeof setTimeout>>();
let evaluateTimer: ReturnType<typeof setTimeout> | null = null;
let evaluateDue = 0;
let enrolling = false;
let warnedSuspended = false;
let started = false;
let generation = 0;
let userId: string | null = null;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
    }, ms);
    function onAbort() {
        clearTimeout(t);
        reject(new Error("aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
});

const jitter = (min: number, max: number) => min + Math.random() * (max - min);

function questName(quest: Quest): string {
    return quest.config.messages?.questName ?? quest.id;
}

function progressOf(quest: Quest, task: Task): number {
    const status = quest.userStatus as { progress?: Record<string, { value?: number; }>; streamProgressSeconds?: number; } | undefined;
    return status?.progress?.[task.type]?.value ?? (quest.config.taskConfigV2 ? 0 : status?.streamProgressSeconds ?? 0);
}

// A missing date means no limit on that side, so a renamed or dropped field can't hide every quest.
function isLive(quest: Quest): boolean {
    const now = Date.now();
    const ends = quest.config.expiresAt ? new Date(quest.config.expiresAt).getTime() : NaN;
    const starts = quest.config.startsAt ? new Date(quest.config.startsAt).getTime() : NaN;
    return !(ends <= now) && !(starts > now);
}

// force: the user asked for this quest on its card, so its kind counts as on.
function pickTask(quest: Quest, force = forced.has(quest.id)): { task: Task; kind: RunKind; } | null {
    const config = (quest.config.taskConfigV2 ?? quest.config.taskConfig) as { tasks?: Partial<Record<TaskType, Task>>; joinOperator?: string; } | undefined;
    if (!config?.tasks || (config.joinOperator === "and" && Object.keys(config.tasks).length > 1)) return null;
    // Older and newer configs don't always repeat the type inside each task; the key is what progress is filed under.
    const tasks: Partial<Record<TaskType, Task>> = {};
    for (const [key, task] of Object.entries(config.tasks)) if (task) tasks[key as TaskType] = { ...task, type: key as TaskType };

    const s = settings.store;
    const video = tasks.WATCH_VIDEO ?? tasks.WATCH_VIDEO_ON_MOBILE;
    if (video && (s.videos || force)) return { task: video, kind: "video" };
    const play = tasks.PLAY_ON_DESKTOP ?? tasks.PLAY_ON_DESKTOP_V2;
    if (play && (s.games || s.direct || force)) return { task: play, kind: s.games || force ? "game" : "direct" };
    if (tasks.ACHIEVEMENT_IN_ACTIVITY && (s.achievements || force)) return { task: tasks.ACHIEVEMENT_IN_ACTIVITY, kind: "achievement" };
    const direct = tasks.PLAY_ACTIVITY ?? tasks.PLAY_ON_XBOX ?? tasks.PLAY_ON_PLAYSTATION;
    if (direct && (s.direct || force)) return { task: direct, kind: "direct" };
    return null;
}

function toast(text: string, variant: "default" | "success" | "critical" = "default") {
    notify(text, variant);
}

// Discord's REST calls reject with the raw response ({ status, body }) and its flux errors carry status too.
function shortError(e: unknown): string {
    const body = (e as { body?: { message?: string; }; } | null | undefined)?.body?.message;
    const text = body ?? (e instanceof Error ? e.message : String(e));
    return text.replace(/\s+/g, " ").slice(0, 80) || "unknown error";
}

// Discord's helper returned the ticket itself in older builds and { ticket, prefetched } now; ask the API directly if it's gone.
async function getProxyTicket(appId: string): Promise<string> {
    let ticket: string | null | undefined;
    try {
        const res = await fetchProxyTicket(appId);
        ticket = typeof res === "string" ? res : res?.ticket;
    } catch (e) {
        logger.warn("Discord's proxy ticket helper failed, asking the API", e);
    }
    if (!ticket) {
        const res = await RestAPI.post({ url: `/applications/${appId}/proxy-tickets`, body: { use_stateless_ticket: true } });
        ticket = (res.body as { ticket?: string; } | undefined)?.ticket;
    }
    if (typeof ticket !== "string" || !ticket) throw new Error("No proxy ticket");
    return ticket;
}

function rateLimited(e: unknown): boolean {
    return (e as { status?: number; } | null | undefined)?.status === 429 || String(e).includes("429");
}

function problem(run: Run, text: string, once = true) {
    run.note = text;
    lastProblem.set(run.questId, text);
    const key = `${run.questId}:${text}`;
    if (once && toasted.has(key)) return;
    toasted.add(key);
    toast(`${run.name}: ${text}`, "critical");
}

// Only a missing exe with direct off lands in unsupported, so a play setting change can fix it.
function onPlaySettingChange() {
    unsupported.clear();
    scheduleEvaluate();
}

// A later request never pushes back one already due sooner, so a long wait (an enrollment hold) can't swallow a retry.
function scheduleEvaluate(delay = 750) {
    if (!started) return;
    const due = Date.now() + delay;
    if (evaluateTimer && evaluateDue <= due) return;
    if (evaluateTimer) clearTimeout(evaluateTimer);
    evaluateDue = due;
    evaluateTimer = setTimeout(evaluate, delay);
}

function questifyHidden(): Set<string> {
    const q = Settings.plugins.Questify as { ignoredQuestIDs?: { questIDs?: string[]; }; } | undefined;
    return new Set(q?.ignoredQuestIDs?.questIDs ?? []);
}

function evaluate() {
    evaluateTimer = null;
    if (!started || !UserStore.getCurrentUser()) return;

    if (QuestStore.isQuestAccessSuspended) {
        if (!warnedSuspended) {
            toast("Quest access is suspended on this account. QuestRunner is paused.", "critical");
            stopAll();
        }
        warnedSuspended = true;
        return;
    }
    warnedSuspended = false;

    const toEnroll: Quest[] = [];
    const hidden = questifyHidden();
    const now = Date.now();
    // The soonest a quest held back by an earlier failure may go again.
    let retryIn = Infinity;

    for (const quest of QuestStore.quests.values()) {
        const status = quest.userStatus;
        const run = runs.get(quest.id);

        if (status?.completedAt || !isLive(quest)) {
            if (run) finishRun(run, !!status?.completedAt);
            forced.delete(quest.id);
            paused.delete(quest.id);
            achievementPosted.delete(quest.id);
            continue;
        }
        if (paused.has(quest.id)) {
            if (run) finishRun(run, false);
            continue;
        }

        const picked = pickTask(quest);
        if (run) {
            if (!picked || picked.kind !== run.kind && !(run.kind === "direct" && picked.kind === "game" && settings.store.direct)) finishRun(run, false);
            continue;
        }
        if (!picked || unsupported.has(quest.id) || achievementPosted.has(quest.id)) continue;

        if (!status?.enrolledAt) {
            // Pressing Complete accepts the quest too, so a quest hidden in Questify still runs when asked for.
            const wanted = forced.has(quest.id) || (settings.store.autoEnroll && !hidden.has(quest.id));
            const enrollIn = (enrollFailedAt.get(quest.id) ?? 0) + ENROLL_RETRY_MS - now;
            if (wanted && enrollIn > 0) retryIn = Math.min(retryIn, enrollIn);
            else if (wanted) toEnroll.push(quest);
            continue;
        }

        const waitFor = (failedAt.get(quest.id) ?? 0) + RETRY_MS - now;
        if (waitFor > 0) {
            retryIn = Math.min(retryIn, waitFor);
            continue;
        }
        startRun(quest, picked.task, picked.kind);
    }

    if (settings.store.oneGameAtATime) {
        const games = [...runs.values()].filter(r => r.kind === "game");
        for (const extra of games.slice(1)) finishRun(extra, false);
    }

    if (retryIn !== Infinity) scheduleEvaluate(retryIn + 1000);
    if (toEnroll.length && !enrolling) void enrollAll(toEnroll);
}

async function enrollAll(quests: Quest[]) {
    enrolling = true;
    const run = generation;
    let wait: number | undefined;
    try {
        for (const [i, quest] of quests.entries()) {
            if (!started || run !== generation) return;
            const blockedUntil = QuestStore.questEnrollmentBlockedUntil;
            const blockedFor = blockedUntil ? new Date(blockedUntil).getTime() - Date.now() : 0;
            if (blockedFor > 0) {
                wait = Math.min(blockedFor + 1000, MAX_TIMEOUT_MS);
                return;
            }

            let result: { type: string; } | undefined;
            try {
                result = await enrollQuest(quest.id, {
                    questContent: QUEST_HOME_DESKTOP,
                    questContentCTA: "ACCEPT_QUEST",
                    sourceQuestContent: QUEST_HOME_DESKTOP,
                    questContentPosition: i,
                    questContentRowIndex: Math.floor(i / 3),
                });
            } catch (e) {
                logger.error(`enroll ${questName(quest)} failed`, e);
            }
            logger.info(`enroll ${questName(quest)}: ${result?.type}`);
            // Discord is already accepting this one (its own button, say); look again once that settles.
            if (result?.type === "previous_in_flight_request") {
                wait = 5000;
                return;
            }
            if (result?.type !== "success") {
                enrollFailedAt.set(quest.id, Date.now());
                // A card press waits on this; let go of it so the card offers the button again instead of hanging.
                if (forced.delete(quest.id)) toast(`Discord didn't accept ${questName(quest)}. Press the button to try again.`, "critical");
                refreshCards();
                return;
            }

            await sleep(jitter(3000, 7000));
        }
    } finally {
        enrolling = false;
        if (run === generation) scheduleEvaluate(wait);
    }
}

function startRun(quest: Quest, task: Task, kind: RunKind) {
    const now = Date.now();
    const run: Run = {
        questId: quest.id, name: questName(quest), kind, task, appIds: [], note: "Starting", abort: new AbortController(),
        progress: progressOf(quest, task), progressAt: null, startedAt: now, sessionAt: now,
    };
    const active = [...runs.values()];

    if (kind === "game") {
        run.appIds = [...new Set([...(task.applications ?? []).map(a => a.id), quest.config.application?.id].filter(Boolean) as string[])];
        if (!run.appIds.length) return;
        if (settings.store.oneGameAtATime && active.some(r => r.kind === "game")) return;
    }
    if (kind === "video" && settings.store.oneVideoAtATime && active.some(r => r.kind === "video")) return;

    runs.set(quest.id, run);
    lastProblem.delete(quest.id);
    const job = kind === "video" ? runVideo(run)
        : kind === "game" ? runGame(run)
            : kind === "direct" ? runDirect(run)
                : runAchievement(run);

    job.then(ok => {
        if (runs.get(run.questId) !== run || run.abort.signal.aborted) return;
        if (ok) {
            const done = !!QuestStore.getQuest(run.questId)?.userStatus?.completedAt || run.kind === "achievement";
            // Progress can land a moment after the last report; check again shortly instead of restarting right away.
            if (!done) failedAt.set(run.questId, Date.now() - RETRY_MS + 30_000);
            // Achievements count as done before Discord says so; wait for that instead of running them again.
            else if (run.kind === "achievement") achievementPosted.add(run.questId);
            finishRun(run, done);
            if (!done) scheduleEvaluate(31_000);
        } else {
            failedAt.set(run.questId, Date.now());
            // A Complete press on an achievement means one try; don't keep authorizing the activity every 5 minutes.
            if (run.kind === "achievement") forced.delete(run.questId);
            finishRun(run, false);
            scheduleEvaluate(RETRY_MS + 1000);
        }
    }, e => {
        if (run.abort.signal.aborted) return;
        logger.error(`${run.name} failed`, e);
        if (rateLimited(e)) problem(run, "Discord is rate limiting quest progress. Trying again in 5 minutes.");
        else problem(run, `Something went wrong (${shortError(e)}). Trying again in 5 minutes.`);
        if (run.kind === "achievement") forced.delete(run.questId);
        failedAt.set(run.questId, Date.now());
        finishRun(run, false);
        scheduleEvaluate(RETRY_MS + 1000);
    });
}

function finishRun(run: Run, completed: boolean) {
    if (runs.get(run.questId) !== run) return;
    runs.delete(run.questId);
    run.abort.abort();

    const others = [...runs.values()];
    if (run.kind === "game" && run.appId && !run.realGame && !others.some(r => r.kind === "game" && r.appId === run.appId)) {
        if (run.spoofed) unspoofGame(run.appId);
        else stopStandIn(run.appId);
    }

    // Play quests both ways: a stand-in game, and the direct kind for quests with no game to run. While another quest
    // still plays the same game the session isn't over yet; that quest clears it when it finishes.
    if (completed && (run.kind === "game" || run.kind === "direct") && run.appId && !run.realGame && settings.store.clearActivity
        && !isKept(run.appId) && !others.some(r => r.appId === run.appId)) {
        const label = gameName(run.appId);
        clearRecentActivity(run.appId, label, run.sessionAt).catch(e => {
            logger.warn(`${label}: couldn't clear recent activity`, e);
            toast(`Couldn't take ${label} off Recent activity.`, "critical");
        });
    }

    if (completed) {
        forced.delete(run.questId);
        lastProblem.delete(run.questId);
        toast(`Quest done: ${run.name}`, "success");
        logger.info(`completed ${run.name}`);
    }
    scheduleEvaluate();
}

function stopAll() {
    generation++;
    for (const run of [...runs.values()]) {
        runs.delete(run.questId);
        run.abort.abort();
    }
    stopAllStandIns();
    unspoofAll();
}

// Games Discord lists with no PC executable (Steam- or Xbox-only, brand-new releases) can't be matched to a
// stand-in process. They're added to RunningGameStore instead, and Discord's own heartbeat manager does the rest,
// the same requests a detected game makes.
interface RunningGame {
    id: string; name: string; exeName: string; exePath: string; cmdLine: string; processName: string;
    pid: number; pidPath: number[]; start: number; hidden: boolean; isLauncher: boolean;
}
type GameStoreShape = { getRunningGames(): RunningGame[]; getGameForPID?(pid: number): RunningGame | null | undefined; };
const spoofedGames = new Map<string, RunningGame>();
let realRunningGames: GameStoreShape["getRunningGames"] | null = null;
let realGameForPID: GameStoreShape["getGameForPID"] | null = null;
let ourRunningGames: GameStoreShape["getRunningGames"] | null = null;
let ourGameForPID: GameStoreShape["getGameForPID"] | null = null;

function patchRunningGames() {
    if (realRunningGames) return;
    const store = RunningGameStore as unknown as GameStoreShape;
    const getRunning = store.getRunningGames;
    const getForPID = store.getGameForPID;
    // If Discord renames this, wrapping a missing method would break game detection client-wide.
    if (typeof getRunning !== "function") {
        logger.error("RunningGameStore.getRunningGames is missing; stand-in reporting is off");
        return;
    }
    realRunningGames = getRunning;
    realGameForPID = getForPID ?? null;
    store.getRunningGames = ourRunningGames = function (this: unknown) {
        const real = getRunning.call(this);
        return spoofedGames.size ? [...real.filter(g => !spoofedGames.has(g.id)), ...spoofedGames.values()] : real;
    };
    if (getForPID) store.getGameForPID = ourGameForPID = function (this: unknown, pid: number) {
        return [...spoofedGames.values()].find(g => g.pid === pid) ?? getForPID.call(this, pid);
    };
}

function unpatchRunningGames() {
    if (!realRunningGames) return;
    const store = RunningGameStore as unknown as GameStoreShape;
    // Only put back what is still ours, so a wrapper another plugin added on top survives.
    if (store.getRunningGames === ourRunningGames) store.getRunningGames = realRunningGames;
    if (realGameForPID && store.getGameForPID === ourGameForPID) store.getGameForPID = realGameForPID;
    realRunningGames = realGameForPID = ourRunningGames = ourGameForPID = null;
}

function spoofGame(appId: string, name: string) {
    if (spoofedGames.has(appId)) return;
    patchRunningGames();
    const exeName = `${name.replace(/[^A-Za-z0-9]/g, "") || "Game"}.exe`;
    const folder = name.replace(/[<>:"/\\|?*]/g, "").trim() || "Game";
    // Windows process ids are multiples of 4.
    const pid = (Math.floor(Math.random() * 15000) + 2000) * 4;
    const game: RunningGame = {
        id: appId, name, exeName, processName: name, pid, pidPath: [pid], start: Date.now(), hidden: false, isLauncher: false,
        exePath: `c:/program files/${folder.toLowerCase()}/${exeName.toLowerCase()}`,
        cmdLine: `C:\\Program Files\\${folder}\\${exeName}`,
    };
    spoofedGames.set(appId, game);
    FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: [], added: [game], games: RunningGameStore.getRunningGames() });
    logger.info(`${name}: no PC executable, reporting it to Discord as running`);
}

function unspoofGame(appId: string) {
    const game = spoofedGames.get(appId);
    if (!game) return;
    spoofedGames.delete(appId);
    // The store may keep the dispatched list as its own, so the fake entry must not be in it.
    const games = (RunningGameStore.getRunningGames() as RunningGame[]).filter(g => g.id !== appId && g.pid !== game.pid);
    FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: [game], added: [], games });
    if (!spoofedGames.size) unpatchRunningGames();
}

function unspoofAll() {
    for (const appId of [...spoofedGames.keys()]) unspoofGame(appId);
    unpatchRunningGames();
}

function stopStandIn(appId: string) {
    Native.stopGame(appId).catch(e => logger.warn("couldn't stop the stand-in game", e));
}

function stopAllStandIns() {
    Native.stopAllGames().catch(e => logger.warn("couldn't stop the stand-in games", e));
}

interface RawExecutable { os?: string; name?: string; is_launcher?: boolean; isLauncher?: boolean; arguments?: string | null; }

// Discord throws some executables away before a quest can ever see them, so a stand-in named after
// one is detected by nothing and the quest sits at zero until it times out. Two separate filters:
// RunningGameStore drops anything whose path contains a name from /games/detectable/exclusions,
// and the play-quest path skips any entry the games database flags as a launcher.
const EXCLUDED_EXES = ["brocrashreporter.exe", "config.exe", "crashreportclient.exe", "crosshairx.exe", "dxsetup.exe",
    "eaanticheat.gameservicelauncher.exe", "eaanticheat.installer.exe", "easyanticheat_setup.exe", "gamerangeroemsetup.exe",
    "install.exe", "launcher.exe", "launcherpatcher.exe", "modlauncher.exe", "pbsetup.exe", "proxyinstallshield.exe",
    "radiant_modtools.exe", "rockstar-games-launcher.exe", "sharex.exe", "start_protected_game.exe", "ue4prereqsetup_x64.exe",
    "ueprereqsetup_x64.exe", "ui32.exe", "unitycrashhandler64.exe", "vrmonitor.exe", "wallpaper64.exe"];
const EXCLUDED_EXE_PATTERN = /vcredist.*\.exe$/i;
// Names that merely look secondary still work; they only lose ties.
const SECONDARY_EXE = /launcher|setup|crash|helper/i;

function exeExcluded(name: string): boolean {
    const lower = name.toLowerCase();
    return EXCLUDED_EXES.some(blocked => lower.includes(blocked)) || EXCLUDED_EXE_PATTERN.test(lower);
}

// Discord returns these in no particular order, so the pick is sorted: the same game always claims
// the same binary instead of a different one each run.
// Only .exe names: some entries are data files (aion.bin, gameguard.des) that no stand-in can be.
// Without a usable exe the quest falls back to reporting the game straight to Discord.
function pickExe(...sources: (RawExecutable[] | undefined)[]): { exe: string; args: string[]; } | null {
    const launchers = new Set<string>();
    const names: string[] = [];
    const argsOf = new Map<string, string[]>();

    for (const list of sources) {
        for (const entry of list ?? []) {
            if (entry?.os !== "win32" || typeof entry.name !== "string") continue;
            const name = entry.name.replace(/^>/, "");
            if (entry.is_launcher ?? entry.isLauncher) launchers.add(name.toLowerCase());
            if (!names.includes(name)) names.push(name);
            // Some games are only told apart by their launch arguments ("hl2.exe -game tf").
            if (typeof entry.arguments === "string" && entry.arguments.trim() && !argsOf.has(name)) argsOf.set(name, entry.arguments.trim().split(/\s+/));
        }
    }

    const usable = names.filter(name => /\.exe$/i.test(name) && !launchers.has(name.toLowerCase()) && !exeExcluded(name));
    usable.sort((a, b) => Number(SECONDARY_EXE.test(a)) - Number(SECONDARY_EXE.test(b)) || a.localeCompare(b));
    return usable[0] ? { exe: usable[0], args: argsOf.get(usable[0]) ?? [] } : null;
}

// Games with no PC executable in Discord's list (often brand-new releases) can still be detected
// through their Epic SKU: Discord's native detector reads Epic's -epicapp launch argument.
async function lookupExe(appId: string): Promise<GameLaunch> {
    const cached = appExeCache.get(appId);
    if (cached) return cached;

    const res = await RestAPI.get({ url: "/applications/public", query: { application_ids: appId } });
    const app = (res.body as { id: string; name: string; executables?: RawExecutable[]; third_party_skus?: { distributor: string; id?: string; }[]; }[])?.[0];
    const name = app?.name ?? "Game";
    // The games database carries the launcher flag even when /applications/public leaves it out.
    const picked = pickExe(app?.executables, GameStore.getDetectableGame(appId)?.executables);
    let exe = picked?.exe ?? null;
    let args: string[] = picked?.args ?? [];

    const epicSku = (app?.third_party_skus ?? GameStore.getDetectableGame(appId)?.thirdPartySkus ?? []).find(s => s.distributor === "epic" && s.id)?.id;
    if (!exe && epicSku) {
        exe = `${name.replace(/[^A-Za-z0-9]/g, "") || "Game"}.exe`;
        args = [`-epicapp=${epicSku}`, `-epicsandboxid=${epicSku}`, "-epicenv=Prod", "-EpicPortal"];
    }

    const info = { name, exe, args };
    appExeCache.set(appId, info);
    return info;
}

// How far before a quest an entry may begin and still count as the stand-in's own session.
const SESSION_GRACE_MS = 120_000;

const keptGames = (): KeptGame[] => settings.store.keepGames ?? [];
const isKept = (appId: string) => keptGames().some(g => g.id === appId);
const gameName = (appId: string, fallback?: string) => GameStore.getDetectableGame(appId)?.name || fallback || `Game ${appId}`;

function setKeptGames(list: KeptGame[]) {
    const byId = new Map(list.filter(g => /^\d{17,20}$/.test(g.id)).map(g => [g.id, { id: g.id, name: g.name }] as const));
    settings.store.keepGames = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function outboxEntries(): Promise<OutboxEntry[]> {
    if (!userId) return [];
    try {
        return (await fetchOutbox(userId))?.entries ?? [];
    } catch (e) {
        logger.warn("couldn't read recent activity", e);
        return ContentInventoryOutboxStore.getUserOutbox(userId)?.entries ?? [];
    }
}

// Every game sitting on your Board: the games you like and your favourite one.
// The board is read off your own profile. /users/@me/widgets is the route that saves it and refuses a read.
async function boardGames(): Promise<KeptGame[]> {
    if (!userId) return [];

    const found = new Map<string, KeptGame>();
    const add = (id: unknown) => {
        if (typeof id === "string" && /^\d{17,20}$/.test(id) && !found.has(id)) found.set(id, { id, name: gameName(id) });
    };

    const res = await RestAPI.get({ url: `/users/${userId}/profile`, query: { with_mutual_guilds: false } });
    const { widgets } = (res.body ?? {}) as { widgets?: unknown; };

    // Widgets arrive nested under "data" from the API and flattened from the store, with the game id spelled
    // either way, so both are accepted rather than one fixed path.
    for (const widget of Array.isArray(widgets) ? widgets : []) {
        const data = (widget as { data?: unknown; })?.data ?? widget;
        const games = (data as { games?: unknown; })?.games;
        for (const game of Array.isArray(games) ? games : []) {
            const entry = game as { game_id?: unknown; gameId?: unknown; };
            add(entry?.game_id ?? entry?.gameId);
        }
    }

    // Your wishlist is deliberately left out: those ids belong to Discord's store, not to applications, so they
    // could never match the game a quest names.
    return [...found.values()];
}

// Discord writes the play session to your profile a little after the quest completes, so this waits for the
// entry to turn up instead of firing once and missing it.
async function clearRecentActivity(appId: string, label: string, since: number) {
    const mine = generation;
    const owner = userId;
    if (!owner) return;
    const calledOff = () => generation !== mine || userId !== owner || !settings.store.clearActivity || isKept(appId);

    for (let tries = 0; tries < 6; tries++) {
        await sleep(tries === 0 ? 5000 : 10_000);
        if (calledOff()) return;

        const entry = (await outboxEntries()).find(e => e.extra?.application_id === appId);
        // Reading the list takes a moment: the account, the setting or the kept games may have changed meanwhile.
        if (calledOff()) return;
        if (!entry) continue;

        // One entry is one unbroken session. If it began before the quest did, it holds time you really played,
        // and Discord deletes the whole entry or nothing, so this leaves it alone and says so.
        const began = Date.parse(entry.started_at ?? "");
        if (Number.isFinite(began) && began < since - SESSION_GRACE_MS) {
            logger.info(`${label}: left on recent activity, the entry starts before the quest did`);
            toast(`Left ${label} on Recent activity: you really played it in that session.`, "critical");
            return;
        }

        await deleteOutboxEntry(entry, owner);
        if (userId !== owner) return;
        if ((await outboxEntries()).some(e => e.id === entry.id)) {
            logger.warn(`${label}: Discord kept the recent activity entry`);
            toast(`Couldn't take ${label} off Recent activity.`, "critical");
        } else {
            logger.info(`${label}: removed from recent activity`);
            toast(`${label} is off your Recent activity.`, "success");
        }
        return;
    }

    logger.info(`${label}: nothing turned up on recent activity to remove`);
}

// Non-game apps (browsers, tools) show up in the non-game list but still count for play quests.
function isAppRunning(appId: string): boolean {
    const store = RunningGameStore as typeof RunningGameStore & { getRunningNonGames?(): { id?: string; }[]; };
    return store.getRunningGames().some(g => g.id === appId) || !!store.getRunningNonGames?.().some(g => g.id === appId);
}

async function runVideo(run: Run): Promise<boolean> {
    const { signal } = run.abort;
    const quest = QuestStore.getQuest(run.questId);
    if (!quest?.userStatus?.enrolledAt) return false;

    const { target } = run.task;
    let done = progressOf(quest, run.task);
    while (done < target) {
        const step = Math.min(target - done, jitter(6, 8));
        run.note = `Watching ${Math.floor(done)}/${target}s`;
        run.progress = done;
        run.progressAt = Date.now();
        await sleep(step * 1000, signal);
        done = Math.min(target, done + step);
        await reportVideoProgress(run.questId, done >= target ? target : Number(done.toFixed(6)));
    }
    run.progress = target;
    return true;
}

async function runGame(run: Run): Promise<boolean> {
    const { signal } = run.abort;

    const sharedStandIn = (id: string) => [...runs.values()].find(r => r !== run && r.kind === "game" && r.appId === id && !r.realGame);

    let appId = run.appIds.find(isAppRunning);
    if (appId) {
        const ownId = appId;
        const shared = sharedStandIn(ownId);
        const ours = !!shared || spoofedGames.has(ownId) || await Native.isGameRunning(ownId).catch(() => false);
        if (signal.aborted) return false;
        run.appId = ownId;
        if (ours) {
            run.spoofed = spoofedGames.has(ownId);
            run.sessionAt = shared?.sessionAt ?? run.startedAt;
            run.note = "Sharing the stand-in game";
        } else {
            run.realGame = true;
            run.note = "Game already running";
        }
    } else {
        let info: GameLaunch | null = null;
        let firstName: string | null = null;
        for (const id of run.appIds) {
            const found = await lookupExe(id);
            if (signal.aborted) return false;
            firstName ??= found.name;
            if (found.exe) {
                appId = id;
                info = found;
                break;
            }
        }
        if (!appId || !info?.exe) {
            const ownId = run.appIds[0];
            if (!ownId) {
                unsupported.add(run.questId);
                problem(run, "This quest names no game.", false);
                return false;
            }
            appId = ownId;
            run.appId = ownId;
            run.spoofed = true;
            const shared = sharedStandIn(ownId);
            if (shared) run.sessionAt = shared.sessionAt;
            spoofGame(ownId, firstName ?? gameName(ownId));
            run.note = "Reporting the game to Discord";
        } else {
            const ownId = appId;
            run.appId = ownId;
            // Native hands back the running stand-in when another quest for this game started it first.
            const shared = sharedStandIn(ownId);
            const res = await Native.launchGame(ownId, info.name, info.exe, info.args);
            if (signal.aborted) {
                if (res.pid && !sharedStandIn(ownId)) stopStandIn(ownId);
                return false;
            }
            if (res.error || !res.pid) {
                problem(run, res.error ?? "The stand-in game didn't start.");
                return false;
            }
            if (shared) run.sessionAt = shared.sessionAt;
            run.note = `Running ${res.path}`;
        }
    }

    // Discord's own heartbeat manager takes over once its detector sees the process; progress lands through the store.
    const startedAt = Date.now();
    const startProgress = progressOf(QuestStore.getQuest(run.questId) ?? ({} as Quest), run.task);
    let seenAt = 0;
    while (!signal.aborted) {
        await sleep(5000, signal);
        const quest = QuestStore.getQuest(run.questId);
        if (!quest || quest.userStatus?.completedAt) return true;

        const progress = progressOf(quest, run.task);
        if (isAppRunning(appId)) seenAt = Date.now();
        if (progress !== run.progress || seenAt && run.progressAt === null) {
            run.progress = progress;
            run.progressAt = seenAt ? Date.now() : null;
        }

        // A spoofed game always looks running, so only real progress shows Discord is counting it.
        if (run.spoofed ? progress > startProgress : seenAt || progress > startProgress) {
            if (!run.spoofed && seenAt && Date.now() - seenAt > LOST_TIMEOUT_MS && !await Native.isGameRunning(appId)) {
                problem(run, "The stand-in game was closed. It starts again in 5 minutes.", false);
                return false;
            }
            const left = Math.max(0, run.task.target - progress);
            run.note = `${Math.floor(progress / 60)}/${Math.round(run.task.target / 60)} min, about ${Math.ceil(left / 60)} min left`;
        } else if (Date.now() - startedAt > DETECT_TIMEOUT_MS) {
            if (run.spoofed && settings.store.direct) {
                if (![...runs.values()].some(r => r !== run && r.kind === "game" && r.spoofed && r.appId === appId)) unspoofGame(appId);
                run.spoofed = false;
                run.kind = "direct";
                return runDirect(run);
            }
            problem(run, run.spoofed
                ? "Discord isn't counting the game. Turn on direct heartbeats to finish it another way."
                : "Discord didn't detect the stand-in game. Check that game detection is on in Discord's settings (Activity Privacy).");
            return false;
        }
    }
    return false;
}

function activityStreamKey(): string | null {
    const dm = ChannelStore.getSortedPrivateChannels()[0]?.id;
    if (dm) return `call:${dm}:1`;

    const guilds = GuildChannelStore.getAllGuilds() as Record<string, { VOCAL?: { channel: { id: string; }; }[]; } | null>;
    const voice = Object.values(guilds).find(g => g?.VOCAL?.length)?.VOCAL?.[0]?.channel.id;
    return voice ? `call:${voice}:1` : null;
}

async function runDirect(run: Run): Promise<boolean> {
    const { signal } = run.abort;
    const isActivity = run.task.type === "PLAY_ACTIVITY";
    const applicationId = isActivity ? undefined : (run.appId ?? run.task.applications?.[0]?.id);
    const streamKey = isActivity ? activityStreamKey() ?? undefined : undefined;

    if (isActivity && !streamKey) {
        problem(run, "Needs at least one DM or voice channel to work.");
        return false;
    }

    // Recent activity gets an entry for the application the heartbeats name, so cleanup needs it too.
    run.appId = applicationId;

    let beats = 0;
    let failures = 0;
    let overshoot = 0;

    try {
        while (!signal.aborted) {
            run.beatError = undefined;
            await sendHeartbeat({ questId: run.questId, applicationId, streamKey, terminal: false });
            beats++;
            // Discord reports a refused heartbeat through its failure event, which fills in beatError before this resumes.
            if (run.beatError !== undefined) {
                if (signal.aborted) break;
                // The failure event has already warned about rate limits.
                if (rateLimited(run.beatError)) return false;
                if (++failures >= 3) {
                    logger.error(`${run.name}: heartbeats refused`, run.beatError);
                    problem(run, "Discord keeps refusing the heartbeats. Trying again in 5 minutes.");
                    return false;
                }
            } else failures = 0;
            const quest = QuestStore.getQuest(run.questId);
            const progress = quest ? progressOf(quest, run.task) : 0;
            run.note = `${Math.floor(progress / 60)}/${Math.round(run.task.target / 60)} min (direct)`;
            run.progress = progress;
            run.progressAt = Date.now();

            // Discord's own client sends no closing beat for a quest that finished; it simply stops.
            if (!quest || quest.userStatus?.completedAt) return true;
            // Target reached but the server hasn't recorded it yet: a few more beats, then leave it
            // to the usual re-check instead of beating on here.
            if (progress >= run.task.target && ++overshoot > 3) return true;

            const left = (run.task.target - progress) * 1000;
            await sleep(left <= 0 ? jitter(4000, 7000) : left < HEARTBEAT_MS ? left + 1500 : HEARTBEAT_MS + jitter(0, 1500), signal);
        }
    } catch (e) {
        if (!signal.aborted) throw e;
    }

    // Stopping early is the one case a real client does report, and it reports the quest alone.
    if (beats) await sendHeartbeat({ questId: run.questId, terminal: true }).catch(() => { });
    return false;
}

async function runAchievement(run: Run): Promise<boolean> {
    const { signal } = run.abort;
    const appId = run.task.applications?.[0]?.id;
    if (!appId) return false;

    const grantsFor = async () => ((await RestAPI.get({ url: "/oauth2/tokens" })).body as { id: string; application?: { id: string; }; }[])
        .filter(t => t.application?.id === appId)
        .map(t => t.id);

    // Only take away access QuestRunner itself gave; an activity the user already authorized keeps working.
    const hadGrant = (await grantsFor()).length > 0;
    if (hadGrant) logger.info(`${run.name}: the activity already had access before, so it keeps it afterwards`);
    if (signal.aborted) return false;

    let result: { ok: boolean; error: string | null; } = { ok: false, error: "No authorization code" };
    let authorized = false;
    try {
        run.note = "Authorizing activity";
        const auth = await RestAPI.post({
            url: `/oauth2/authorize?client_id=${appId}&response_type=code&scope=identify%20applications.entitlements&state=`,
            body: { authorize: true },
        });
        const location = (auth.body as { location?: string; })?.location;
        const code = location ? new URL(location).searchParams.get("code") : null;
        authorized = !!code;

        if (code && !signal.aborted) {
            let referrer: string | undefined;
            try {
                const url = new URL(`https://${appId}.discordsays.com/`);
                url.searchParams.set("instance_id", `i-${Math.random().toString(36).slice(2, 12)}`);
                url.searchParams.set("platform", "desktop");
                url.searchParams.set("discord_proxy_ticket", await getProxyTicket(appId));
                referrer = url.toString();
            } catch (e) {
                logger.warn("proxy ticket failed", e);
            }

            if (!signal.aborted) {
                run.note = "Posting achievement";
                result = await Native.completeActivityAchievement(appId, code, run.task.target, run.questId, referrer);
            }
        }
    } finally {
        if (authorized && !hadGrant) {
            try {
                for (const id of await grantsFor()) await RestAPI.del({ url: `/oauth2/tokens/${id}` });
            } catch (e) {
                logger.warn("deauthorize failed", e);
                toast(`${run.name}: couldn't remove the activity's access. Remove it in User Settings, Authorized Apps.`, "critical");
            }
        }
    }

    if (result.ok) {
        run.progress = run.task.target;
        run.progressAt = Date.now();
    } else {
        logger.error(`${run.name} achievement failed`, result.error);
        if (!signal.aborted) problem(run, `The activity didn't accept the achievement (${result.error ?? "no reason given"}).`);
    }
    return result.ok && !signal.aborted;
}

// Discord attaches a stack trace to quest progress analytics; keep only Discord's own frames so client mods don't show up in it.
function cleanStack(stack: string | undefined): string {
    if (!stack) return "";
    const lines = stack.split("\n");
    return [lines[0], ...lines.slice(1).filter(l => /https:\/\/(?:\w+\.)?discord\.com\//.test(l))].join("\n");
}

type QuestifySettings = {
    enabled?: boolean;
    disableQuestsEverything?: boolean;
    autoCompleteQuests?: boolean;
    autoCompleteQuestsUnpaused?: boolean;
    autoCompleteQuestTypes?: Record<string, boolean>;
};

// Mirrors Questify's own checks: its automatic finisher only runs while unpaused, and its per-type list is what
// puts its Complete buttons (and its card patches) in place. "Disable everything" switches all of it off.
function questifyFinisherOn(): boolean {
    const q = Settings.plugins.Questify as QuestifySettings | undefined;
    if (!q?.enabled || q.disableQuestsEverything) return false;
    const automatic = !!q.autoCompleteQuests && q.autoCompleteQuestsUnpaused !== false;
    return automatic || Object.values(q.autoCompleteQuestTypes ?? {}).some(Boolean);
}

function turnOffQuestifyFinisher() {
    const q = Settings.plugins.Questify as QuestifySettings | undefined;
    if (!q) return;
    q.autoCompleteQuests = false;
    const types = ["WATCH_VIDEO", "WATCH_VIDEO_ON_MOBILE", "PLAY_ON_DESKTOP", "PLAY_ON_XBOX", "PLAY_ON_PLAYSTATION", "PLAY_ACTIVITY", "ACHIEVEMENT_IN_ACTIVITY"];
    q.autoCompleteQuestTypes = Object.fromEntries([...new Set([...types, ...Object.keys(q.autoCompleteQuestTypes ?? {})])].map(k => [k, false]));
    toast("Questify's finisher is off. Restart Discord to finish switching it off.", "success");
}

function QuestifyNotice() {
    const q = Settings.plugins.Questify as QuestifySettings | undefined;

    if (questifyFinisherOn()) {
        return (
            <Notice variant="warning" action={<Button size="small" onClick={turnOffQuestifyFinisher}>Turn finisher off</Button>}>
                Questify's own quest finisher is on. Keep Questify if you like it, but turn its finisher off. Otherwise both plugins work on the same quest at once, and Questify's way is easier for Discord to catch.
            </Notice>
        );
    }
    if (q?.enabled) {
        return <Notice variant="positive">Questify is on and its finisher is off. That's the right setup: Questify runs the quest page, QuestRunner finishes the quests.</Notice>;
    }
    return <Notice variant="info">Questify is off. You don't need it for QuestRunner to work.</Notice>;
}

// One shared 1 s timer for every card and the status panel, instead of one interval per mounted card.
const tickers = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let tickWasActive = true;

// A card can change while nothing runs, when the timer below leaves it alone.
function refreshCards() {
    for (const tick of tickers) tick();
}

function useTick() {
    const [, tick] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => {
        tickers.add(tick);
        tickTimer ??= setInterval(() => {
            // Nothing counts down while no quest is running, so idle cards don't re-render; one last tick shows the finished state.
            const active = runs.size > 0;
            if (active || tickWasActive) refreshCards();
            tickWasActive = active;
        }, 1000);
        return () => {
            tickers.delete(tick);
            if (!tickers.size && tickTimer) {
                clearInterval(tickTimer);
                tickTimer = null;
            }
        };
    }, []);
}

function clock(seconds: number): string {
    const s = Math.max(0, Math.ceil(seconds));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// Videos, play time and direct heartbeats all move in real time, so the card can count down between reports.
function shownProgress(quest: Quest, task: Task, run: Run | undefined): number {
    const stored = progressOf(quest, task);
    if (!run || run.progressAt === null) return Math.max(stored, run?.progress ?? 0);
    const live = run.kind === "achievement" ? run.progress : run.progress + (Date.now() - run.progressAt) / 1000;
    return Math.min(task.target, Math.max(stored, live));
}

function completeNow(questId: string) {
    forced.add(questId);
    paused.delete(questId);
    failedAt.delete(questId);
    enrollFailedAt.delete(questId);
    unsupported.delete(questId);
    achievementPosted.delete(questId);
    lastProblem.delete(questId);
    scheduleEvaluate(0);
    refreshCards();
}

function stopQuest(questId: string) {
    paused.add(questId);
    forced.delete(questId);
    const run = runs.get(questId);
    if (run) finishRun(run, false);
    refreshCards();
}

function cardState(quest: Quest) {
    const picked = pickTask(quest, true);
    if (!picked) return null;
    const run = runs.get(quest.id);
    const left = picked.task.target - shownProgress(quest, picked.task, run);
    const instant = picked.kind === "achievement";

    if (run) return { text: instant ? "Completing..." : `Completing (${clock(left)})`, running: true };
    // Not accepted yet: our button accepts it, so it must not look like it is already waiting its turn.
    if (!quest.userStatus?.enrolledAt) {
        return forced.has(quest.id) ? { text: "Accepting...", running: true } : { text: "Accept and finish", running: false };
    }
    if (!paused.has(quest.id) && pickTask(quest) && !unsupported.has(quest.id) && !achievementPosted.has(quest.id)) {
        const retrying = Date.now() - (failedAt.get(quest.id) ?? 0) < RETRY_MS;
        return { text: retrying ? "Trying again soon" : "Queued", running: true };
    }
    return { text: instant ? "Complete now" : `Complete (${clock(left)})`, running: false };
}

function QuestCardButton({ quest, size }: { quest: Quest; size: string; }) {
    useTick();
    const current = QuestStore.getQuest(quest.id) ?? quest;
    if (current.userStatus?.completedAt) return null;
    const state = cardState(current);
    if (!state) return null;

    return (
        <DiscordButton
            size={size}
            variant={state.running ? "secondary" : "primary"}
            fullWidth={true}
            text={state.text}
            onClick={() => state.running ? stopQuest(quest.id) : completeNow(quest.id)}
        />
    );
}

function hasCardButton(quest: Quest | undefined): boolean {
    if (!started || !quest || questifyFinisherOn() || QuestStore.isQuestAccessSuspended) return false;
    if (quest.userStatus?.completedAt || !isLive(quest)) return false;

    const picked = pickTask(quest, true);
    if (!picked) return false;
    // Activity achievement quests have no plain Accept button: Discord's "Launch Quest" opens the activity as
    // well, which this never needs. Our button takes its place and accepts the quest without opening anything.
    return !!quest.userStatus?.enrolledAt || picked.kind === "achievement";
}

// Replaces Discord's button on accepted quests QuestRunner can do, and on not-yet-accepted activity achievement
// quests, whose only button (Launch Quest) would open the activity. Anything else keeps Discord's own button.
function questButton(quest: Quest | undefined, size: string, accepted: boolean) {
    if (!quest || !hasCardButton(quest)) return null;
    if (!accepted && pickTask(quest, true)?.kind !== "achievement") return null;
    return (
        <ErrorBoundary noop>
            <QuestCardButton quest={quest} size={size} />
        </ErrorBoundary>
    );
}

// Discord enrolls the quest just before this runs; only the player itself is skipped.
function skipVideoPlayer(quest: Quest | undefined): boolean {
    if (!started || !quest || !settings.store.skipVideoPlayer || quest.userStatus?.completedAt || QuestStore.isQuestAccessSuspended || !isLive(quest)) return false;
    if (pickTask(quest)?.kind !== "video") return false;

    paused.delete(quest.id);
    failedAt.delete(quest.id);
    // Discord's accept request is still on its way here; only say it's being watched once Discord took the quest.
    if (quest.userStatus?.enrolledAt) announceVideo(quest.id);
    else waitForVideoEnroll(quest.id);
    scheduleEvaluate(0);
    return true;
}

function announceVideo(questId: string) {
    const quest = QuestStore.getQuest(questId);
    if (!quest) return;
    const busy = settings.store.oneVideoAtATime && [...runs.values()].some(r => r.kind === "video" && r.questId !== questId);
    toast(busy
        ? `${questName(quest)}: queued. QuestRunner watches one video at a time, in the background.`
        : `${questName(quest)}: QuestRunner is watching it in the background. The quest card shows the time left.`);
}

// Discord's accept can sit behind a captcha, so this allows a while before calling it a failure.
const VIDEO_ENROLL_WAIT_MS = 120_000;

function waitForVideoEnroll(questId: string) {
    clearTimeout(pendingVideos.get(questId));
    pendingVideos.set(questId, setTimeout(() => settleVideoEnroll(questId, !!QuestStore.getQuest(questId)?.userStatus?.enrolledAt), VIDEO_ENROLL_WAIT_MS));
}

// Discord's video opener fires the accept request without awaiting it. A guarded accept (Questify returns
// {type:"cancelled"}) dispatches neither QUESTS_ENROLL_SUCCESS nor _FAILURE, so read the result here.
function watchVideoEnroll<T>(questId: string, request: T): T {
    if (request instanceof Promise) {
        request.then(
            (result: { type?: string; } | undefined) => {
                if (result?.type === "success") settleVideoEnroll(questId, true);
                else if (result?.type !== "previous_in_flight_request") settleVideoEnroll(questId, false);
            },
            () => settleVideoEnroll(questId, false)
        );
    }
    return request;
}

function settleVideoEnroll(questId: string, accepted: boolean) {
    const timer = pendingVideos.get(questId);
    if (timer === undefined) return;
    clearTimeout(timer);
    pendingVideos.delete(questId);
    if (!started) return;

    if (accepted) {
        announceVideo(questId);
        return;
    }
    const quest = QuestStore.getQuest(questId);
    if (quest?.userStatus?.enrolledAt || quest?.userStatus?.completedAt) return;
    toast(`Discord didn't accept ${quest ? questName(quest) : "the quest"}, so nothing is running. Press Accept again.`, "critical");
}

function clearPendingVideos() {
    for (const timer of pendingVideos.values()) clearTimeout(timer);
    pendingVideos.clear();
}

function waitingQuests() {
    const out: string[] = [];
    for (const quest of QuestStore.quests.values()) {
        const status = quest.userStatus;
        if (runs.has(quest.id) || !status?.enrolledAt || status.completedAt || !isLive(quest)) continue;
        const name = questName(quest);
        if (paused.has(quest.id)) out.push(`${name}: stopped by you. Press Complete on the quest card to start it again`);
        else if (unsupported.has(quest.id)) out.push(`${name}: can't be done (${lastProblem.get(quest.id) ?? "not supported"})`);
        else if (achievementPosted.has(quest.id)) out.push(`${name}: achievement sent, waiting for Discord to mark it done`);
        else if (!pickTask(quest)) out.push(pickTask(quest, true)
            ? `${name}: this kind of quest is turned off. Press Complete on the quest card to do it anyway`
            : `${name}: this kind of quest isn't supported`);
        else if (failedAt.has(quest.id) && Date.now() - (failedAt.get(quest.id) ?? 0) < RETRY_MS) out.push(`${name}: trying again soon${lastProblem.has(quest.id) ? ` (${lastProblem.get(quest.id)})` : ""}`);
        else out.push(`${name}: waiting for its turn`);
    }
    return out;
}

const stack = { display: "flex", flexDirection: "column", gap: 8 } as const;
const gameRow = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } as const;

function KeepPanel() {
    const [busy, setBusy] = React.useState(false);
    const [recent, setRecent] = React.useState<KeptGame[] | null>(null);
    const [, redraw] = React.useReducer((n: number) => n + 1, 0);
    const kept = keptGames();

    React.useEffect(() => {
        void outboxEntries().then(entries => setRecent(entries.flatMap(entry => {
            const id = entry.extra?.application_id;
            return id ? [{ id, name: gameName(id, entry.extra?.game_name) }] : [];
        })), () => setRecent([]));
    }, []);

    const save = (list: KeptGame[]) => {
        setKeptGames(list);
        redraw();
    };

    const addBoard = async () => {
        setBusy(true);
        try {
            const found = await boardGames();
            save([...keptGames(), ...found]);
            toast(found.length ? `Keeping ${found.length} game${found.length === 1 ? "" : "s"} from your Board.` : "No games on your Board.", found.length ? "success" : "critical");
        } catch (e) {
            logger.error("couldn't read the Board", e);
            toast("Couldn't read your Board.", "critical");
        } finally {
            setBusy(false);
        }
    };

    const addable = (recent ?? []).filter(game => !kept.some(k => k.id === game.id));

    const row = (game: KeptGame, label: string, onClick: () => void) => (
        <div key={game.id} style={gameRow}>
            <Paragraph>{game.name}</Paragraph>
            <Button size="small" variant="secondary" onClick={onClick}>{label}</Button>
        </div>
    );

    return (
        <Card style={stack}>
            <Heading tag="h4">Games to keep on your profile</Heading>
            <Paragraph>These stay on Recent activity even after a quest finishes for them. While the setting above is on, every other game a quest finishes comes off. Add Board games keeps every game already shown on your profile: the ones you like and your favourite.</Paragraph>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <Button size="small" disabled={busy} onClick={addBoard}>Add Board games</Button>
                {kept.length ? <Button size="small" variant="secondary" onClick={() => save([])}>Clear the list</Button> : null}
            </div>
            {kept.length
                ? kept.map(game => row(game, "Remove", () => save(kept.filter(k => k.id !== game.id))))
                : <Paragraph>Nothing kept yet.</Paragraph>}
            {addable.length
                ? <>
                    <Heading tag="h4">On your Recent activity now</Heading>
                    {addable.map(game => row(game, "Keep", () => save([...kept, game])))}
                </>
                : null}
        </Card>
    );
}

function StatusPanel() {
    useTick();

    const list = [...runs.values()];
    const waiting = waitingQuests();

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <Card style={stack}>
                <Heading tag="h4">What is this?</Heading>
                <Paragraph>QuestRunner does your Discord quests for you. Press Accept on a quest and it finishes it on its own. You only come back to claim the reward, and solve the captcha Discord shows when you claim.</Paragraph>
                <Paragraph>Video quests: it plays the video in the background in real time, reporting progress every few seconds like a real viewer, so it takes as long as the video. Discord's video player doesn't open. By default it watches one video at a time.</Paragraph>
                <Paragraph>Quests with a Launch Quest button (find things inside an activity): press Complete on the quest card. QuestRunner gives the activity access to your account for a moment, tells it the goal was reached, then takes the access away again.</Paragraph>
                <Paragraph>Every quest it can do gets a Complete button on its card, even kinds you turned off below. While a quest runs, the button shows the time left. Press it to stop that quest.</Paragraph>
                <Paragraph>Play quests: it starts a tiny, invisible stand-in program named after the game, so Discord's own game detection sees a process for that game. When the time is up, the quest is done and the stand-in closes. Play quests can't go faster than their real time, because Discord's servers time them, but several can run at once.</Paragraph>
                <Paragraph>While a stand-in runs, your friends see "Playing" that game on your profile, and Discord may add it to your Registered Games. Antivirus software sometimes blocks the stand-in, since it's a brand-new unsigned file. Allow it if that happens.</Paragraph>
            </Card>
            <Card style={stack}>
                <Heading tag="h4">Before you use it</Heading>
                <Paragraph>Automating quests breaks Discord's Terms of Service. Discord can suspend quest access, or worse, on accounts it catches. Use it on an account you're fine risking.</Paragraph>
            </Card>
            <Card style={stack}>
                <Heading tag="h4">How is this different from Questify?</Heading>
                <Paragraph>Questify is mostly a better quest page: sorting, hiding, alerts and more. Its quest finisher just tells Discord "I'm playing", with no game running. Discord has started suspending quest access for that.</Paragraph>
                <Paragraph>QuestRunner only finishes quests. For play quests it runs a process Discord can actually see, instead of only claiming one is running.</Paragraph>
            </Card>
            <QuestifyNotice />
            <Card style={stack}>
                <Heading tag="h4">Running now</Heading>
                {list.length
                    ? list.map(r => <Paragraph key={r.questId}>{r.name}: {r.note}</Paragraph>)
                    : <Paragraph>Nothing running. Accept a quest and it shows up here.</Paragraph>}
                {waiting.length > 0 && (
                    <>
                        <Heading tag="h4">Waiting</Heading>
                        {waiting.map(w => <Paragraph key={w}>{w}</Paragraph>)}
                    </>
                )}
            </Card>
            <Card style={stack}>
                <Heading tag="h4">Stand-in files</Heading>
                <Paragraph>Stand-ins are kept in %APPDATA%\QuestRunner\games so the next quest for the same game starts faster. Each one is under 300 KB.</Paragraph>
                <Button
                    size="small"
                    variant="secondary"
                    style={{ alignSelf: "flex-start" }}
                    disabled={list.some(r => r.kind === "game")}
                    onClick={async () => {
                        try {
                            const res = await Native.deleteStandIns();
                            toast(res.ok ? "Stand-in files deleted." : res.error ?? "Couldn't delete them.", res.ok ? "success" : "critical");
                        } catch (e) {
                            logger.error("couldn't delete the stand-in files", e);
                            toast("Couldn't delete them. Restart Discord and try again.", "critical");
                        }
                    }}
                >
                    Delete stand-in files
                </Button>
            </Card>
        </div>
    );
}

function warnQuestify() {
    if (questifyFinisherOn()) {
        toast("Questify's quest finisher is also on. Open QuestRunner's settings to turn it off.", "critical");
    }
}

function onConnectionOpen() {
    const id = UserStore.getCurrentUser()?.id ?? null;
    if (id === userId) {
        scheduleEvaluate(3000);
        return;
    }
    userId = id;
    stopAll();
    warnedSuspended = false;
    failedAt.clear();
    enrollFailedAt.clear();
    unsupported.clear();
    achievementPosted.clear();
    toasted.clear();
    lastProblem.clear();
    forced.clear();
    paused.clear();
    clearPendingVideos();
    scheduleEvaluate(3000);
}

const onStoreChange = () => scheduleEvaluate();

export default definePlugin({
    name: "QuestRunner",
    description: "Does your Discord quests for you. Accept a quest and it finishes by itself: videos in real time, play quests by running a tiny invisible stand-in game. Open settings for the full explanation.",
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    settings,
    cleanStack,
    hasCardButton,
    questButton,
    skipVideoPlayer,
    watchVideoEnroll,

    patches: [
        {
            find: "NetworkActionNames.QUEST_VIDEO_PROGRESS,",
            noWarn: true,
            replacement: {
                match: /stack_trace:Error\(\)\.stack\?\?""/g,
                replace: "stack_trace:$self.cleanStack(Error().stack)"
            }
        },
        {
            // Opening a video quest: Discord enrolls it, then opens the player. Stop before the player
            // (older builds set captions there, newer ones auto-unmute).
            find: ".QUEST_VIDEO_ENROLLMENT_RETRY_ATTEMPTED,",
            replacement: [
                {
                    match: /(?=let\{(?:setCaptionEnabled|muted):)/,
                    replace: "if($self.skipVideoPlayer(arguments[0]?.quest))return;"
                },
                {
                    // The accept request runs before the skip above; its result settles a skipped video right away.
                    match: /\(0,\i\.\i\)\((\i)\.id,\{questContent:\i,questContentCTA:\i\.\i\.ACCEPT_QUEST,sourceQuestContent:\i\}\)/,
                    replace: "$self.watchVideoEnroll($1.id,$&)"
                }
            ]
        },
        {
            // Quest card button. Put in front of Discord's choice instead of inside it, so Questify's own patch here still fits.
            find: "config.taskConfigV2.tasks).length)return",
            predicate: () => settings.store.cardButtons && !questifyFinisherOn(),
            replacement: {
                match: /(?<=\i=)(?=function\(\)\{switch\((\i)\)\{case (\i\.\i)\.UNENROLLED:return\(0,\i\.jsx\)\(\i,\{quest:(\i),taskType:\i,size:(\i),)/,
                replace: "$self.questButton($3,$4,$1===$2.ENROLLED||$1===$2.INCOMPLETE)??"
            }
        },
        {
            // Quest Home tiles show only the game's link once a play quest is accepted, with no quest button to replace.
            // Skip that layout for quests QuestRunner can do, so the tile falls back to the one with the button.
            // Goes in front of the condition: Questify inserts its own check right after the state check.
            find: "QUEST_HOME_TILE_FOOTER,",
            predicate: () => settings.store.cardButtons && !questifyFinisherOn(),
            replacement: {
                match: /(?=\(\i===\i\.\i\.ENROLLED\|\|\i===\i\.\i\.INCOMPLETE\)&&.{0,100}?\(0,\i\.\i\)\((\i)\)\?\(0,\i\.jsx\)\("div",\{className:.{0,60}?,children:\(0,\i\.jsx\)\(\i,\{quest:\1,content:)/,
                replace: "!$self.hasCardButton($1)&&"
            }
        },
        {
            // Quest bar above the account panel.
            find: "collapsed-with-rewards\":\"collapsed-without-rewards",
            predicate: () => settings.store.cardButtons && !questifyFinisherOn(),
            replacement: {
                match: /(?<=,(\i)=null;return )(?=(\i)\?\1=\(0,\i\.jsx\)\(\i,\{quest:(\i),sourceQuestContent:\i\}\):)/,
                replace: "!$2&&($1=$self.questButton($3,\"sm\",!0))?0:"
            }
        }
    ],

    flux: {
        CONNECTION_OPEN: onConnectionOpen,
        LOGOUT: () => {
            userId = null;
            stopAll();
            clearPendingVideos();
        },
        QUESTS_FETCH_CURRENT_QUESTS_SUCCESS: () => scheduleEvaluate(),
        QUESTS_ENROLL_SUCCESS: ({ enrolledQuestUserStatus }: { enrolledQuestUserStatus?: { questId?: string; }; }) => {
            if (enrolledQuestUserStatus?.questId) settleVideoEnroll(enrolledQuestUserStatus.questId, true);
            scheduleEvaluate();
        },
        QUESTS_ENROLL_FAILURE: ({ questId }: { questId: string; }) => settleVideoEnroll(questId, false),
        QUESTS_SEND_HEARTBEAT_SUCCESS: () => scheduleEvaluate(),
        QUESTS_SEND_HEARTBEAT_FAILURE: ({ questId, error }: { questId: string; error?: unknown; }) => {
            const run = runs.get(questId);
            if (!run) return;
            run.beatError = error ?? new Error("heartbeat failed");
            if (rateLimited(error)) problem(run, "Discord is rate limiting quest progress.");
        },
    },

    start() {
        void showFreeNotice();
        started = true;
        userId = UserStore.getCurrentUser()?.id ?? null;
        // Left over from an older version that had an instant video mode; nothing reads it any more.
        const stored = Settings.plugins.QuestRunner as Record<string, unknown>;
        if ("videoMode" in stored) delete stored.videoMode;
        stopAllStandIns();
        QuestStore.addChangeListener(onStoreChange);
        warnQuestify();
        applyStillPreviews();
        scheduleEvaluate(3000);
    },

    stop() {
        started = false;
        QuestStore.removeChangeListener(onStoreChange);
        if (evaluateTimer) clearTimeout(evaluateTimer);
        evaluateTimer = null;
        stopAll();
        clearPendingVideos();
        applyStillPreviews();
    },
});
