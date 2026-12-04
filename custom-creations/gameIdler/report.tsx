/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import { Settings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { gitHashShort } from "@shared/vencordUserAgent";
import { copyToClipboard } from "@utils/clipboard";
import { classNameFactory } from "@utils/css";
import { Logger } from "@utils/Logger";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, RestAPI, useEffect, useState } from "@webpack/common";

import { settings } from ".";
import { BadgeProgress, loadBadges, nextUpdate, savedPending, tierFor } from "./badges";
import { analyticsBlocked, trackingBlockers } from "./conflicts";
import { notify } from "./notify";
import { RunEntry, savedRuns } from "./runLog";
import { clientInfo } from "./science";

const cl = classNameFactory("vc-gts-");
const logger = new Logger("GameIdler");

// Add Games sends 15-minute sessions, which the run log rounds up to 0.3 h; anything longer can only be
// GameTimeSpoof's old Add Time.
const ADD_GAMES_MAX_HOURS = 0.3;

const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const onOff = (v: unknown) => v == null ? "unknown" : v ? "on" : "off";

async function loadConsents(): Promise<Record<string, boolean> | null> {
    try {
        const { body } = await RestAPI.get({ url: "/users/@me/consent" });
        return Object.fromEntries(Object.entries(body ?? {}).map(([k, v]: [string, any]) => [k, v?.consented === true]));
    } catch {
        return null;
    }
}

function badgeLine(name: string, unit: string, b: BadgeProgress | undefined) {
    if (!b) return `${name}: not on this account or couldn't read`;
    const { tier, next } = tierFor(b, b.current);
    return `${name}: ${b.current} ${unit} (${tier?.name ?? "no rank yet"}${next ? `, next ${next.name} at ${next.threshold}` : ", top rank"})`;
}

function runLine(r: RunEntry) {
    const what = r.longestHours > ADD_GAMES_MAX_HOURS ? "Add Time (old version)" : "Add Games";
    const sent = r.sent === r.sessions ? `${r.sent} sessions` : `${r.sent}/${r.sessions} sessions`;
    const status = r.status + (r.httpStatus ? ` (HTTP ${r.httpStatus})` : "");
    const base = (r.baseHours == null && r.baseGames == null ? "badges unknown" : `badges then ${r.baseHours ?? "?"} h / ${r.baseGames ?? "?"} games`)
        + (r.waitingHours ? `, ${r.waitingHours} h still waiting` : "")
        + (r.spoofing ? ", idling or real-game reporting on" : "");
    const fresh = r.newGames == null ? "" : `, ${r.newGames} unplayed`;
    return `- ${utc(r.at)} · ${what} · ${r.games} games${fresh} · ${r.hours} h in ${sent} · longest ${r.longestHours} h · ${r.backdated} dated in the past · ${status} · ${base}`;
}

export async function buildReport() {
    const now = Date.now();
    const [badges, consents] = await Promise.all([
        loadBadges().catch(e => {
            logger.warn("Couldn't read badges for the report", e);
            return null;
        }),
        loadConsents()
    ]);
    const client = (() => {
        try {
            return clientInfo();
        } catch {
            return null;
        }
    })();
    const noTrack = Settings.plugins.NoTrack;
    const blockers = (() => {
        try {
            return trackingBlockers();
        } catch {
            return null;
        }
    })();
    const { games, rotation, rotateMinutes, reportRealGames, updateClock } = settings.store;
    const runs = savedRuns();
    const pending = savedPending();
    const waitingGames = pending.reduce((sum, p) => sum + p.games, 0);
    // Only a daily update this account has really been seen to run is named; otherwise the report says it's unknown.
    const countedAt = waitingGames ? nextUpdate(now) : null;

    const lines = [
        `GameIdler report, ${utc(now)}`,
        `Equicord ${gitHashShort} · Discord ${client?.channel ?? "?"} build ${client?.build ?? "?"} · ${client?.os ?? "?"} ${client?.osVersion ?? ""}`.trimEnd(),
        "",
        "Settings",
        `- Idling ${games.split(",").filter(s => s.trim()).length} game(s), rotation ${rotation} every ${rotateMinutes} min`,
        `- Real-game reporting: ${onOff(reportRealGames)} (only used while Discord's own reports are blocked)`,
        `- Idling games reported by: ${analyticsBlocked ? "GameIdler itself (Discord's own reports are blocked)" : "Discord itself"}`,
        `- Discord "Use data to personalize": ${onOff(consents?.personalization)} · "Use data to improve Discord": ${onOff(consents?.usage_statistics)}`,
        `- NoTrack: ${isPluginEnabled("NoTrack") ? "enabled" : "disabled"}, disable analytics ${onOff(noTrack?.disableAnalytics)}, allow badge tracking ${onOff(noTrack?.allowBadgeTracking)} → Discord's own reports ${analyticsBlocked ? "blocked" : "allowed"}`,
        `- Other tracking blockers: ${blockers == null ? "couldn't check" : blockers.length ? blockers.join(", ") : "none found"}`,
        "",
        "Badges",
        ...badges ? [`- ${badgeLine("Game Time", "h", badges.time)}`, `- ${badgeLine("Game Variety", "games", badges.variety)}`] : ["- Couldn't read badges"],
        `- Daily update around ${updateClock ? `${String(Math.floor(updateClock.minuteUtc / 60)).padStart(2, "0")}:${String(updateClock.minuteUtc % 60).padStart(2, "0")} UTC (learned ${utc(updateClock.learnedAt)})` : "unknown (not seen yet)"}`,
        `- Games waiting to be counted: ${pending.length ? pending.map(p => `${p.games} from ${utc(p.at)}`).join("; ") : "none"}`,
        ...waitingGames ? [`- Expected at: ${countedAt != null ? `the daily update around ${utc(countedAt)}` : "Discord's next daily update (time not known yet)"}`] : [],
        "",
        `Runs (newest first, ${runs.length} saved)`,
        ...runs.length ? [...runs].reverse().map(runLine) : ["- None saved yet"]
    ];

    return lines.join("\n");
}

function ReportModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const [text, setText] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        // Closed before the report was ready: don't overwrite whatever the user copied since.
        let closed = false;
        buildReport().then(async t => {
            if (closed) return;
            setText(t);
            try {
                await copyToClipboard("```\n" + t + "\n```");
                notify("Report copied. Paste it to whoever is helping you.", "success");
            } catch (e) {
                logger.warn("Couldn't copy the report", e);
                notify("Couldn't copy the report. Select the text and copy it yourself.", "critical");
            }
        }, e => {
            logger.error("Couldn't build the report", e);
            if (!closed) setFailed(true);
        });
        return () => void (closed = true);
    }, []);

    const copyAgain = () => text && copyToClipboard("```\n" + text + "\n```").then(
        () => notify("Report copied.", "success"),
        () => notify("Couldn't copy the report.", "critical")
    );

    return (
        <Modal
            {...modalProps}
            size="md"
            title="GameIdler Report"
            subtitle="No token, user ID or username is included."
            actions={[
                { text: "Close", variant: "secondary", onClick: modalProps.onClose },
                { text: "Copy Again", variant: "primary", onClick: copyAgain, disabled: !text }
            ]}
        >
            {failed
                ? <Paragraph>Couldn't build the report. Details are in the console (Ctrl+Shift+I).</Paragraph>
                : text
                    ? <pre className={cl("report")}>{text}</pre>
                    : <Paragraph>Checking your badges and settings...</Paragraph>}
        </Modal>
    );
}

export function openReport() {
    openModal(props => (
        <ErrorBoundary>
            <ReportModal modalProps={props} />
        </ErrorBoundary>
    ));
}
