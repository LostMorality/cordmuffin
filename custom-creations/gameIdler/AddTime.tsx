/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { FormSwitch } from "@components/FormSwitch";
import { Heading } from "@components/Heading";
import { Notice } from "@components/Notice";
import { Paragraph } from "@components/Paragraph";
import { classNameFactory } from "@utils/css";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, TextInput, useEffect, useMemo, useState } from "@webpack/common";

import { DetectableApp, executableKey, fakeExePath } from ".";
import { BadgeKind, BadgeProgress, formatWhen, getPending, loadBadges, nextUpdate, prunePending, tierFor } from "./badges";
import { Conflicts, usePersonalization } from "./conflicts";
import { startCredit, useCrediting } from "./job";
import { notify } from "./notify";
import { CreditProgress, loadPlayedIds, planCredit } from "./science";

const cl = classNameFactory("vc-gts-");

// Discord stopped counting added hours in late November 2026, but an added session still puts its game on the
// Game Variety badge. One short session per game is all that takes.
const ADD_SESSION_MS = 15 * 60_000;
const MS_PER_REQUEST = 700;
const SESSIONS_PER_REQUEST = 10;
const LONG_RUN_MS = 10 * 60_000;

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

function formatWait(ms: number) {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 1) return "under a minute";
    if (minutes < 60) return `about ${minutes} min`;
    const hours = Math.floor(minutes / 60);
    return `about ${minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`}`;
}

function pickRandom(pool: DetectableApp[], count: number) {
    const picked = [...pool];
    for (let i = picked.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [picked[i], picked[j]] = [picked[j], picked[i]];
    }
    return picked.slice(0, count);
}

const digits = (value: string, max: number) => {
    const n = value.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
    return n && Number(n) > max ? String(max) : n;
};

function progressText({ sent, total, etaMs, waitingMs }: CreditProgress) {
    const count = `Added ${sent.toLocaleString()} of ${plural(total, "game")}`;
    if (waitingMs) return `${count}. Discord asked to wait, trying again in ${Math.ceil(waitingMs / 1000)} s...`;
    return etaMs == null ? `${count}...` : `${count}, ${formatWait(etaMs)} left.`;
}

type Badges = Partial<Record<BadgeKind, BadgeProgress>>;

// Only a time learned from this account's own badges is shown; until then it says so instead of guessing.
function countedBy(at: number) {
    const next = nextUpdate(at);
    return next == null ? "at Discord's next daily update (within a day)" : `at Discord's next daily update, around ${formatWhen(next)}`;
}

// Added hours no longer count, so this only shows where the badge stands.
function TimeLine({ progress }: { progress: BadgeProgress; }) {
    const { tier } = tierFor(progress, progress.current);
    return (
        <div className={cl("badge-line")}>
            <Heading tag="h5">Game Time</Heading>
            <Paragraph>{`${tier?.name ?? "Not earned yet"}: ${plural(progress.current, "hour")}`}</Paragraph>
        </div>
    );
}

function VarietyLine({ progress, waiting, adding }: { progress: BadgeProgress; waiting: number; adding: number | null; }) {
    const now = tierFor(progress, progress.current);
    const after = progress.current + waiting + (adding ?? 0);
    const then = tierFor(progress, after);
    const parts = [`${now.tier?.name ?? "Not earned yet"}: ${plural(progress.current, "game")}`];
    if (waiting) parts.push(`+${waiting.toLocaleString()} waiting`);
    if (adding) parts.push(`${after.toLocaleString()} after this${then.tier !== now.tier ? ` (ranks up to ${then.tier?.name})` : ""}`);
    parts.push(then.next ? `next: ${then.next.name} at ${then.next.threshold.toLocaleString()}, ${(then.next.threshold - after).toLocaleString()} to go` : "top rank");
    return (
        <div className={cl("badge-line")}>
            <Heading tag="h5">Game Variety</Heading>
            <Paragraph>{parts.join(" · ")}</Paragraph>
        </div>
    );
}

function AddGames({ modalProps, apps, pool, label }: { modalProps: RenderModalProps; apps: DetectableApp[]; pool?: DetectableApp[]; label: string; }) {
    const [count, setCount] = useState("10");
    const [newOnly, setNewOnly] = useState(true);
    const [played, setPlayed] = useState<Set<string> | null | "failed">(null);
    const [badges, setBadges] = useState<Badges | null | "failed">(null);
    const busy = useCrediting();
    const personalized = usePersonalization();

    useEffect(() => {
        loadPlayedIds().then(setPlayed, () => setPlayed("failed"));
        loadBadges().then(b => {
            setBadges(b);
            prunePending(b);
        }, () => setBadges("failed"));
    }, []);

    const knownPlayed = played instanceof Set ? played : null;
    const single = !pool && apps.length === 1;
    const source = pool ?? apps;

    const available = useMemo(
        () => !single && newOnly && knownPlayed ? source.filter(a => !knownPlayed.has(a.id)) : source,
        [source, single, newOnly, knownPlayed]
    );

    const gameCount = pool ? Math.min(Number(count) || 0, available.length) : available.length;
    const alreadyPlayed = single && !!knownPlayed?.has(apps[0].id);
    const estimateMs = Math.ceil(gameCount / SESSIONS_PER_REQUEST) * MS_PER_REQUEST;

    const problem = busy ? "Games are already being added. Wait for it to finish, or stop it from the box in the corner."
        : personalized === false ? "Turn on \"Use data to personalize my Discord experience\" first, or Discord won't count the games."
        : alreadyPlayed ? `You've already played ${apps[0].name}, so adding it won't change your Game Variety.`
        : played === null ? "Checking which games you've played..."
        : gameCount < 1 ? (source.length && !available.length ? "No games left that you haven't played. Turn off the switch above to include them." : "Pick at least one game.")
            : null;

    // For random picks with the switch off, nobody knows yet how many of them will be new.
    const newCount = !knownPlayed ? null
        : pool ? (newOnly ? gameCount : null)
            : available.filter(a => !knownPlayed.has(a.id)).length;

    const summary = `Adds ${plural(gameCount, "game")}${newCount != null && newCount !== gameCount ? ` (${newCount.toLocaleString()} new to you)` : ""}.`
        + " Only games you haven't played before raise Game Variety."
        + ` Takes ${formatWait(estimateMs)} and runs in the background, so you can close this.`
        + (estimateMs > LONG_RUN_MS ? " Keep Discord open until it's done; Stop keeps what's already added." : "");

    const knownBadges = badges && badges !== "failed" ? badges : null;
    const pending = knownBadges ? getPending(knownBadges) : null;
    const addingGames = problem ? null : newCount;

    function add() {
        if (problem) return;
        const targets = pool ? pickRandom(available, gameCount) : available;
        const plan = planCredit(targets.map(app => ({ id: app.id, name: app.name, executable: executableKey(fakeExePath(app)) })), ADD_SESSION_MS);
        startCredit({
            plan,
            played: knownPlayed,
            badges: knownBadges,
            describe: sent => plural(sent, "game"),
            progressText,
            doneText: () => `Added ${plural(targets.length, "game")}. New ones show up on your Game Variety badge ${countedBy(Date.now())}.`
        });
        notify("Adding games in the background.", "default");
        modalProps.onClose();
    }

    const playedNote = played === null ? "Checking which games you've played..."
        : played === "failed" ? "Couldn't load your play history, so played games can't be left out."
            : `${plural(available.length, "game")} ${pool ? "to pick from" : "to add"}.`;

    return (
        <Modal
            {...modalProps}
            size="sm"
            title="Add Games"
            subtitle={pool
                ? "Picks random games Discord can detect and adds them to your Game Variety."
                : `Adds ${label}${apps.length > 1 ? ` (${apps.length} games)` : ""} to your Game Variety.`}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: modalProps.onClose },
                { text: "Add to Variety", variant: "primary", onClick: add, disabled: !!problem }
            ]}
        >
            <Notice.Warning className={cl("notice")}>
                Discord stopped counting added hours in late November 2026. Added games still count toward Game Variety, at Discord's next daily update.
                For Game Time hours, idle a game and keep Discord open: that counts in real time.
            </Notice.Warning>
            <Conflicts />
            {badges === null && <Paragraph className={cl("badges")}>Checking your badges...</Paragraph>}
            {badges === "failed" || knownBadges && !knownBadges.time && !knownBadges.variety
                ? <Paragraph className={cl("badges")}>Couldn't read your badge progress. Discord may not have these badges on your account yet.</Paragraph>
                : knownBadges && pending && (
                    <div className={cl("badges")}>
                        {knownBadges.time && <TimeLine progress={knownBadges.time} />}
                        {knownBadges.variety && <VarietyLine progress={knownBadges.variety} waiting={pending.games} adding={addingGames} />}
                        {pending.games > 0 && pending.newest != null && (
                            <Paragraph>
                                Your added games should be counted {countedBy(pending.newest)}.
                                {nextUpdate(pending.newest) == null && " The exact time shows here once the plugin has seen your badges update."}
                            </Paragraph>
                        )}
                    </div>
                )}
            {!single && (
                <FormSwitch
                    title="Only unplayed games"
                    description={`Games you've already played don't raise Game Variety. ${playedNote}`}
                    value={newOnly}
                    onChange={setNewOnly}
                    hideBorder
                />
            )}
            {pool && (
                <div className={cl("time-input", "count")}>
                    <Heading tag="h5">Number of Games</Heading>
                    <div className={cl("count-row")}>
                        <TextInput value={count} onChange={v => setCount(digits(v, available.length))} placeholder="10" />
                        <Button size="small" variant="secondary" onClick={() => setCount(String(available.length))} disabled={!available.length}>
                            All ({available.length.toLocaleString()})
                        </Button>
                    </div>
                </div>
            )}
            <Paragraph>{problem ?? summary}</Paragraph>
        </Modal>
    );
}

export function openAddGames(apps: DetectableApp[], label: string, pool?: DetectableApp[]) {
    openModal(props => (
        <ErrorBoundary>
            <AddGames modalProps={props} apps={apps} pool={pool} label={label} />
        </ErrorBoundary>
    ));
}
