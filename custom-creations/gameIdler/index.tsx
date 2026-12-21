/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { HeaderBarButton } from "@api/HeaderBar";
import { plugins, stopPlugin } from "@api/PluginManager";
import { definePluginSettings, migratePluginSettings, PlainSettings, Settings } from "@api/Settings";
import { Button } from "@components/Button";
import { GameControllerIcon } from "@components/Icons";
import { Link } from "@components/Link";
import { Paragraph } from "@components/Paragraph";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { RunningGame } from "@vencord/discord-types";
import { FluxDispatcher, RestAPI, RunningGameStore, UserStore } from "@webpack/common";

import { type AccountBadges, loadBadges, type PendingCredit, savedPending, type SeenBadges, switchBadgeAccount, type UpdateClock } from "./badges";
import { analyticsBlocked } from "./conflicts";
import { openGameBrowser } from "./GameBrowser";
import { cancelCredit, stopCredit } from "./job";
import { notify } from "./notify";
import { openReport } from "./report";
import { type RunEntry, savedRuns } from "./runLog";
import { beginSession, continueSession, ReportedGame } from "./science";
import { showFreeNotice } from "./freeNotice";

const NAME = "GameIdler";
const OLD_NAME = "GameTimeSpoof";

// Runs as the file loads, before any plugin starts. The flag rides along with the moved settings, so only people
// who really used GameTimeSpoof see the rename notice; an entry holding nothing but "off" is just an unused install.
(() => {
    const all = PlainSettings.plugins;
    const old = all?.[OLD_NAME];
    if (!all || NAME in all || !old) return;
    if (old.enabled || Object.keys(old).some(k => k !== "enabled")) old.renameNotice = true;
})();
migratePluginSettings(NAME, OLD_NAME);

const RENAME_NOTICE = "GameTimeSpoof is now GameIdler. Discord stopped counting added hours, so hours now only count while a game is idling. Add Games still adds new games for Game Variety.";
const OLD_COPY_NOTICE = "An old copy of GameTimeSpoof is still installed. Delete its folder.";

const logger = new Logger(NAME);

export interface DetectableApp {
    id: string;
    name: string;
    aliases: string[];
    themes: string[];
    icon_hash: string | null;
    cover_image_hash: string | null;
    executables?: { os: string; name: string; }[];
}

interface LiveSession {
    sessionId: string;
    reportedAt: number;
    begun: boolean;
}

type TrackedGame = ReportedGame & LiveSession;
type FakeGame = RunningGame & TrackedGame & { pidPath: number[]; start: number; };

// Discord's own client beats every 5 minutes; a beat never claims more than that plus a little timer drift.
const REPORT_INTERVAL = 5 * 60_000;
const MAX_REPORT = REPORT_INTERVAL + 2 * 60_000;
const FAKE_PID_BASE = 0x7f000001;
const LOAD_RETRY_MS = 60_000;
const MAX_LOAD_RETRY_MS = 15 * 60_000;

export const settings = definePluginSettings({
    games: {
        type: OptionType.STRING,
        description: "Games to show as running. Use application IDs or exact game names from Discord's detectable list, separated by commas. Rotation replaces this with one game at a time.",
        default: "",
        onChange: () => restart()
    },
    rotation: {
        type: OptionType.SELECT,
        description: "Switch games automatically, so each one counts toward the Game Variety badge. My favorites goes through the games you starred, one by one. Random game picks a new one each time.",
        options: [
            { label: "Off", value: "off", default: true },
            { label: "My favorites", value: "favorites" },
            { label: "Random game", value: "random" }
        ],
        onChange: () => updateRotation(true)
    },
    rotateMinutes: {
        type: OptionType.SLIDER,
        description: "Minutes to idle each game before switching to the next one.",
        markers: [5, 10, 15, 30, 60],
        default: 15,
        onChange: () => updateRotation(false)
    },
    favorites: {
        type: OptionType.CUSTOM,
        default: [] as string[],
        description: ""
    },
    pending: {
        type: OptionType.CUSTOM,
        default: [] as PendingCredit[],
        description: ""
    },
    updateClock: {
        type: OptionType.CUSTOM,
        default: null as UpdateClock | null,
        description: ""
    },
    lastSeen: {
        type: OptionType.CUSTOM,
        default: null as SeenBadges | null,
        description: ""
    },
    badgeAccount: {
        type: OptionType.CUSTOM,
        default: "",
        description: ""
    },
    otherAccounts: {
        type: OptionType.CUSTOM,
        default: {} as Record<string, AccountBadges>,
        description: ""
    },
    runLog: {
        type: OptionType.CUSTOM,
        default: [] as RunEntry[],
        description: ""
    },
    reportRealGames: {
        type: OptionType.BOOLEAN,
        description: "While NoTrack blocks Discord's analytics with its badge tracking option off, Discord stops counting the games you really play. This reports them itself so their time still counts. Turn it off to send nothing for real games.",
        default: true,
        onChange: () => updateRealTracking()
    },
    renameNotice: {
        type: OptionType.BOOLEAN,
        description: "",
        default: false,
        hidden: true
    }
});

// While added games are waiting, a look at the badges each hour catches the daily update and learns when it runs.
const BADGE_CHECK_INTERVAL = 3_600_000;
let badgeTimer: ReturnType<typeof setInterval> | undefined;

function checkBadges() {
    if (settings.store.pending.length) loadBadges().catch(e => logger.warn("Couldn't check badge progress", e));
}

let active = false;
let generation = 0;
let trackRealPlay = false;
let rotationTimer: ReturnType<typeof setInterval> | undefined;
let rotationRun = 0;
let loadFailures = 0;
let reportTimer: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let lastTick = 0;
let appliedKey = "";
let userId = "";

let detectable: Promise<DetectableApp[]> | null = null;
let fakeGames: FakeGame[] = [];
const realGames = new Map<number, TrackedGame>();
let original: Pick<typeof RunningGameStore, "getRunningGames" | "getGameForPID" | "getGameOrTransformedSubgameForPID" | "getVisibleGame" | "getVisibleRunningGames"> | null = null;

export function loadDetectable() {
    detectable ??= RestAPI.get({ url: "/applications/detectable" }).then(res => res.body as DetectableApp[]);
    detectable.catch(() => detectable = null);
    return detectable;
}

const parseGames = (value: string) => value.split(",").map(s => s.trim()).filter(Boolean);
const isFakePid = (pid: number | undefined) => pid != null && pid >= FAKE_PID_BASE && pid % 2 === 1;

// A rotation still waiting on the game list must not write a game once rotation was changed or turned off.
async function rotate(announce = false) {
    if (!active) return;
    const run = rotationRun;
    const current = () => active && run === rotationRun;
    try {
        const { favorites, games, rotation } = settings.store;
        if (rotation === "random") {
            const apps = (await loadDetectable()).filter(a => a.id !== games.trim());
            if (current() && apps.length) settings.store.games = apps[Math.floor(Math.random() * apps.length)].id;
            return;
        }
        const ids = new Set(favorites.length ? (await loadDetectable()).map(a => a.id) : []);
        const valid = favorites.filter(id => ids.has(id));
        if (!current()) return;
        if (valid.length) settings.store.games = valid[(valid.indexOf(games.trim()) + 1) % valid.length];
        else if (announce) notify("Rotation has no favorites to switch to. Star games in the Game Browser to add them.", "critical");
        else logger.warn("Rotation has no favorites to switch to");
    } catch (e) {
        if (current()) logger.error("Couldn't switch games", e);
    }
}

function updateRotation(switchNow: boolean) {
    clearInterval(rotationTimer);
    rotationTimer = undefined;
    rotationRun++;
    if (!active) return;
    const { rotation, favorites, games, rotateMinutes } = settings.store;
    if (rotation === "off") return;
    if (switchNow || !games.trim() || rotation === "favorites" && !favorites.includes(games.trim())) rotate(switchNow);
    rotationTimer = setInterval(() => rotate(), rotateMinutes * 60_000);
}

// Stopping a game while rotation runs would only last until the next switch, so Stop turns rotation off too.
export function stopRotation() {
    if (settings.store.rotation === "off") return false;
    settings.store.rotation = "off";
    return true;
}

function resolveApp(apps: DetectableApp[], entry: string) {
    if (/^\d{17,20}$/.test(entry)) return apps.find(a => a.id === entry);
    const lower = entry.toLowerCase();
    return apps.find(a => a.name.toLowerCase() === lower);
}

export function isSpoofing(app: DetectableApp, games: string) {
    const name = app.name.toLowerCase();
    return games.split(",").some(e => {
        const entry = e.trim();
        return entry === app.id || entry.toLowerCase() === name;
    });
}

export function exeName(app: DetectableApp) {
    return app.executables?.find(e => e.os === "win32")?.name.replace(/^>/, "")
        ?? `${app.name.replace(/[^\w]/g, "")}.exe`;
}

export const fakeExePath = (app: DetectableApp) => `c:/program files/${exeName(app)}`;

// Discord reports a game's executable as the last two parts of its lowercased path, e.g. "bin/foo.exe".
export function executableKey(exePath: string) {
    return exePath.toLowerCase().replace(/\/$/, "").split(/[\\/]/).slice(-2).join("/");
}

function makeFakeGame(app: DetectableApp, index: number): FakeGame {
    const exePath = fakeExePath(app);
    const pid = FAKE_PID_BASE + index * 2;
    const now = Date.now();

    return {
        id: app.id,
        name: app.name,
        exePath,
        cmdLine: `"${exePath}"`,
        executable: executableKey(exePath),
        // Games found outside a store have no distributor; Discord's /activities rejects an empty one.
        distributor: undefined as unknown as string,
        pid,
        pidPath: [pid],
        start: now,
        ...newSession(now),
        lastFocused: Math.floor(now / 1000),
        lastLaunched: now,
        nativeProcessObserverId: pid,
        hidden: false,
        isLauncher: false
    };
}

const withoutFakes = (games: RunningGame[]) => games.filter(g => !isFakePid(g.pid));
const newSession = (now: number): LiveSession => ({ sessionId: crypto.randomUUID(), reportedAt: now, begun: false });

// Idling games are reported by Discord's own heartbeat manager, which reads the patched store. Only while NoTrack
// drops those reports does the plugin send them itself, so they are never counted twice.
const trackedGames = (): TrackedGame[] => [...analyticsBlocked ? fakeGames : [], ...realGames.values()];

function begin(game: TrackedGame) {
    const now = Date.now();
    game.begun = true;
    game.reportedAt = now;
    beginSession(game, game.sessionId).catch(e => {
        logger.error(`Couldn't report that ${game.name} started`, e);
        // The next tick opens the session again instead of continuing one Discord never saw start.
        if (game.reportedAt === now) game.begun = false;
    });
}

// The report timer fires every REPORT_INTERVAL; once it is overdue past the drift allowance, the PC slept or the
// clock jumped, so a final beat sent before the late tick catches up must not claim that time.
const timerOverdue = (now: number) => now - lastTick > MAX_REPORT || now < lastTick;

function beat(game: TrackedGame, final: boolean, asUser?: string) {
    if (!game.begun) {
        if (!final) begin(game);
        return;
    }
    const now = Date.now();
    const from = game.reportedAt;
    const elapsed = final && timerOverdue(now) ? 0 : Math.max(0, Math.min(now - from, MAX_REPORT));
    game.reportedAt = now;
    continueSession(game, game.sessionId, elapsed, final, asUser).catch(e => {
        logger.error(`Couldn't report play time for ${game.name}`, e);
        // A missed beat's time rides on the next one, still within the cap.
        if (!final && game.reportedAt === now) game.reportedAt = Math.max(from, now - MAX_REPORT);
    });
}

function withFakes(games: RunningGame[] = []) {
    const fakeIds = new Set(fakeGames.map(g => g.id));
    return [...games.filter(g => !isFakePid(g.pid) && (!g.id || !fakeIds.has(g.id))), ...fakeGames];
}

interface GamesAction {
    type: string;
    games?: RunningGame[];
    removed?: RunningGame[];
    __gameIdler?: boolean;
}

function trackRealGames(games: RunningGame[]) {
    if (!trackRealPlay) return;
    const fakeIds = new Set(fakeGames.map(g => g.id));
    const livePids = new Set<number>();

    for (const game of games) {
        // Same skip list as Discord's own heartbeat manager: launchers only, hidden games still count.
        if (!game.id || game.pid == null || isFakePid(game.pid) || fakeIds.has(game.id) || game.isLauncher) continue;
        livePids.add(game.pid);
        if (realGames.has(game.pid)) continue;
        const tracked: TrackedGame = {
            id: game.id,
            name: game.name,
            executable: game.exePath ? executableKey(game.exePath) : game.name,
            fingerprint: (game as RunningGame & { executableFingerprint?: string; }).executableFingerprint,
            detectionEnabled: RunningGameStore.isDetectionEnabled(game),
            ...newSession(Date.now())
        };
        realGames.set(game.pid, tracked);
        begin(tracked);
    }

    for (const [pid, game] of realGames) {
        if (livePids.has(pid)) continue;
        beat(game, true);
        realGames.delete(pid);
    }
}

function interceptor(action: GamesAction) {
    if (action.type !== "RUNNING_GAMES_CHANGE" || action.__gameIdler) return false;
    trackRealGames(action.games ?? []);
    if (!fakeGames.length) return false;
    action.games = withFakes(action.games);
    if (Array.isArray(action.removed)) action.removed = action.removed.filter(g => !isFakePid(g.pid));
    return false;
}

function dispatchChange(added: RunningGame[], removed: RunningGame[]) {
    FluxDispatcher.dispatch({
        type: "RUNNING_GAMES_CHANGE",
        added,
        removed,
        games: original ? RunningGameStore.getRunningGames() : withoutFakes(RunningGameStore.getRunningGames()),
        __gameIdler: true
    });
}

function patchStore() {
    if (original) return;
    original = {
        getRunningGames: RunningGameStore.getRunningGames,
        getGameForPID: RunningGameStore.getGameForPID,
        getGameOrTransformedSubgameForPID: RunningGameStore.getGameOrTransformedSubgameForPID,
        getVisibleGame: RunningGameStore.getVisibleGame,
        getVisibleRunningGames: RunningGameStore.getVisibleRunningGames
    };
    const o = original;

    RunningGameStore.getRunningGames = function () {
        return withFakes(o.getRunningGames.call(this));
    };
    RunningGameStore.getVisibleRunningGames = function () {
        return withFakes(o.getVisibleRunningGames.call(this));
    };
    RunningGameStore.getVisibleGame = function () {
        return o.getVisibleGame.call(this) ?? fakeGames[0] ?? null;
    };
    RunningGameStore.getGameForPID = function (pid) {
        return fakeGames.find(g => g.pid === pid) ?? o.getGameForPID.call(this, pid);
    };
    RunningGameStore.getGameOrTransformedSubgameForPID = function (pid) {
        return fakeGames.find(g => g.pid === pid) ?? o.getGameOrTransformedSubgameForPID.call(this, pid);
    };
}

function unpatchStore() {
    if (!original) return;
    Object.assign(RunningGameStore, original);
    original = null;
}

async function apply() {
    const entries = parseGames(settings.store.games);
    if (!active || !entries.length) return;
    const run = generation;

    let apps: DetectableApp[];
    try {
        apps = await loadDetectable();
    } catch (e) {
        if (run !== generation || !active) return;
        logger.error("Failed to fetch detectable games", e);
        // One notice per outage; retries back off so a long outage doesn't flood the notification log.
        if (!loadFailures) notify("GameIdler couldn't load Discord's game list. It'll keep trying in the background.", "critical");
        const delay = Math.min(LOAD_RETRY_MS * 2 ** loadFailures, MAX_LOAD_RETRY_MS);
        loadFailures++;
        retryTimer = setTimeout(() => run === generation && apply(), delay);
        return;
    }
    loadFailures = 0;
    if (run !== generation || !active) return;

    // An id and a name for the same game would otherwise idle it twice and report its time twice.
    const resolved: DetectableApp[] = [];
    for (const entry of entries) {
        const app = resolveApp(apps, entry);
        if (!app) notify(`Can't idle "${entry}": it isn't a game Discord can detect.`, "critical");
        else if (!resolved.some(a => a.id === app.id)) resolved.push(app);
    }
    if (!resolved.length) return;

    fakeGames = resolved.map(makeFakeGame);
    dropRealCopies();
    patchStore();
    dispatchChange(fakeGames, []);
    if (analyticsBlocked) fakeGames.forEach(begin);
    logger.info("Idling", fakeGames.map(g => g.name).join(", "));
}

function tick() {
    const now = Date.now();
    const games = trackedGames();
    // A long gap means the PC slept or the clock jumped: count on from now instead of claiming that time.
    if (now - lastTick > 2 * REPORT_INTERVAL || now < lastTick) {
        for (const game of games) game.reportedAt = now;
    } else {
        for (const game of games) beat(game, false);
    }
    lastTick = now;
}

// A real game that is idled too would be reported twice until Discord's next process change, so its own session ends.
function dropRealCopies() {
    const fakeIds = new Set(fakeGames.map(g => g.id));
    for (const [pid, game] of realGames) {
        if (!fakeIds.has(game.id)) continue;
        beat(game, true);
        realGames.delete(pid);
    }
}

function endRealGames() {
    for (const game of realGames.values()) beat(game, true);
    realGames.clear();
}

// The account switcher doesn't restart plugins. Sessions begun on the old account end there, with its cached
// report token, and every game opens a new session on the new account.
function switchAccount(oldUser: string) {
    stopCredit();
    for (const game of trackedGames()) beat(game, true, oldUser);
    const now = Date.now();
    for (const game of fakeGames) Object.assign(game, newSession(now));
    realGames.clear();
    lastTick = now;
    if (analyticsBlocked) fakeGames.forEach(begin);
    trackRealGames(RunningGameStore.getRunningGames());
}

function clear() {
    generation++;
    clearTimeout(retryTimer);
    const removed = fakeGames;
    if (analyticsBlocked) for (const game of removed) beat(game, true);
    fakeGames = [];
    unpatchStore();
    if (removed.length) dispatchChange([], removed);
    // A real game that was hidden behind an idled one is reported again right away, not at the next process change.
    if (removed.length) trackRealGames(RunningGameStore.getRunningGames());
}

function restart() {
    if (!active) return;
    const key = parseGames(settings.store.games).join(",").toLowerCase();
    if (key === appliedKey) return;
    appliedKey = key;
    // A new game list from the user is a fresh attempt, so a failure gets its own notice and a short retry.
    loadFailures = 0;
    clear();
    apply();
}

// Real games are only reported while Discord's own game reports are blocked, and only if the user wants it.
function updateRealTracking() {
    const on = active && analyticsBlocked && settings.store.reportRealGames;
    if (on === trackRealPlay) return;
    trackRealPlay = on;
    if (on) trackRealGames(RunningGameStore.getRunningGames());
    else endRealGames();
}

// Saved state from GameTimeSpoof: added hours no longer count, so only the games stay on the waiting list,
// and the removed session test's runs are dropped.
function cleanOldState() {
    const { pending, runLog } = settings.store;
    if (pending.some(p => p.hours || p.baseHours != null || !p.games)) {
        settings.store.pending = savedPending().filter(p => p.games > 0).map(p => ({ ...p, hours: 0, baseHours: null }));
    }
    if (runLog.some(r => (r.kind as string) !== "add")) settings.store.runLog = savedRuns();
}

function showRenameNotice() {
    if (!settings.store.renameNotice) return;
    settings.store.renameNotice = false;
    notify(RENAME_NOTICE, "default", NAME, true);
}

// Both folders load side by side if the old one was left behind; two copies fight over the same running games.
function stopOldCopy() {
    const old = plugins[OLD_NAME];
    if (!active || !old?.started) return;
    try {
        stopPlugin(old);
        Settings.plugins[OLD_NAME].enabled = false;
    } catch (e) {
        logger.error("Couldn't stop the old GameTimeSpoof", e);
    }
    notify(OLD_COPY_NOTICE, "critical", NAME, true);
}

let oldCopyTimer: ReturnType<typeof setTimeout> | undefined;

export default definePlugin({
    name: "GameIdler",
    description: "Shows any detectable PC game as running, so Game Time hours and Game Variety count, in real time.",
    tags: ["Activity", "Fun"],
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    settings,

    flux: {
        CONNECTION_OPEN({ user }: { user?: { id: string; }; }) {
            const id = user?.id ?? UserStore.getCurrentUser()?.id;
            if (!active || !id || id === userId) return;
            const old = userId;
            userId = id;
            if (old) switchAccount(old);
            switchBadgeAccount(id);
            checkBadges();
        }
    },

    settingsAboutComponent: () => (
        <>
            <div className="vc-gts-about-buttons">
                <Button onClick={openGameBrowser}>Open Game Browser</Button>
                <Button variant="secondary" onClick={openReport}>Copy Report</Button>
            </div>
            <Paragraph>
                Game names must match an entry in <Link href="https://discord.com/api/v9/applications/detectable">Discord's detectable games list</Link>. Press Ctrl+F on that page to search it.
            </Paragraph>
        </>
    ),

    headerBarButton: {
        icon: GameControllerIcon,
        render: () => <HeaderBarButton icon={GameControllerIcon} tooltip="Game Browser" position="bottom" onClick={openGameBrowser} />
    },

    start() {
        void showFreeNotice();
        active = true;
        cleanOldState();
        showRenameNotice();
        // Plugins start one after another in the same pass, so the old copy may start after this one.
        oldCopyTimer = setTimeout(stopOldCopy, 0);
        lastTick = Date.now();
        userId = UserStore.getCurrentUser()?.id ?? "";
        switchBadgeAccount(userId);
        appliedKey = parseGames(settings.store.games).join(",").toLowerCase();
        FluxDispatcher.addInterceptor(interceptor);
        updateRealTracking();
        apply();
        updateRotation(false);
        reportTimer = setInterval(tick, REPORT_INTERVAL);
        badgeTimer = setInterval(checkBadges, BADGE_CHECK_INTERVAL);
        checkBadges();
    },

    stop() {
        active = false;
        cancelCredit();
        clearInterval(rotationTimer);
        clearInterval(reportTimer);
        clearInterval(badgeTimer);
        clearTimeout(oldCopyTimer);
        rotationTimer = reportTimer = badgeTimer = undefined;
        oldCopyTimer = undefined;
        rotationRun++;
        loadFailures = 0;
        const index = FluxDispatcher._interceptors.indexOf(interceptor);
        if (index !== -1) FluxDispatcher._interceptors.splice(index, 1);
        endRealGames();
        trackRealPlay = false;
        clear();
        appliedKey = "";
        userId = "";
    }
});
