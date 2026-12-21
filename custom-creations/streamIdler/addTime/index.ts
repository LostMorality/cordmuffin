/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { Logger } from "@utils/Logger";

import { currentUserId } from "../profile";
import { claimSeconds, currentJob, hoursText, jobId, loadJob, noteResult, notify, onJob, reconcileJob, sendsTotal, sentSeconds, setPluginRunning } from "./job";
import { startFriends, stopFriends } from "./friends";
import { mountJobBox, unmountJobBox } from "./JobBox";
import { type LedgerRow, ledgerRows, loadLedger } from "./ledger";
import { configureRaiser, idleRaiserHooks, installHooks, removeHooks } from "./raiser";
import { loadReport, saveReport } from "./resend";
import { mountRestartBox, unmountRestartBox } from "./RestartBox";
import { noteSendResult, noteStreamerReport, startScheduler, stopScheduler, whyNotEarning } from "./scheduler";

export { openAddStreamTime } from "./AddStreamTime";
export { Panel as AddTimePanel } from "./Panel";

const logger = new Logger("StreamIdler");

let running = false;
let offJob: (() => void) | undefined;
// Runs after every plugin's start(), so a report watcher installed at the same time sits under this one.
let lateSync: ReturnType<typeof setTimeout> | undefined;

// A real report of this account's own stream (the farm's, or the user's in Friends mode) is kept so later hours can
// send it again instead of ending the stream for each one.
function onRaised(props: Record<string, unknown>) {
    saveReport(props, currentUserId());
}

function onResult(row: LedgerRow, ok: boolean) {
    noteSendResult(ok);
    noteResult(row, ok);
}

// Only the account that started the job earns, and only in the desktop app (the hosted second-account window is web).
const isEnabled = () => {
    const job = currentJob();
    return running && job != null && IS_DISCORD_DESKTOP && currentUserId() === job.userId;
};

// Hooks and the corner box exist only while a job does; without one nothing is ever edited.
function syncJob() {
    if (running && currentJob() && IS_DISCORD_DESKTOP) {
        installHooks();
        mountJobBox();
        mountRestartBox();
    } else {
        removeHooks();
        unmountJobBox();
        unmountRestartBox();
    }
}

let starts = 0;

export function startAddTime() {
    if (running) return;
    running = true;
    const start = ++starts;
    setPluginRunning(true);
    configureRaiser({ whyNot: whyNotEarning, onRaised, claimSeconds, jobId, onStreamerReport: noteStreamerReport, onResult });
    startFriends();
    const ledgerReady = loadLedger();
    void loadReport();
    offJob = onJob(syncJob);
    startScheduler(isEnabled);
    void Promise.all([loadJob(), ledgerReady]).then(([job]) => {
        if (!running || start !== starts) return;
        if (job) reconcileJob(ledgerRows());
        job = currentJob();
        syncJob();
        if (job && IS_DISCORD_DESKTOP && currentUserId() === job.userId)
            notify(`Continuing to add streaming time: ${hoursText(sentSeconds(job))} of ${hoursText(job.total)} h sent (${job.sent.length} of ${sendsTotal(job)}).`);
    }).catch(e => logger.error("Couldn't pick up the kept job", e));
    lateSync = setTimeout(syncJob, 0);
}

export function stopAddTime() {
    if (!running) return;
    running = false;
    setPluginRunning(false);
    clearTimeout(lateSync);
    offJob?.();
    offJob = undefined;
    stopScheduler();
    stopFriends();
    removeHooks();
    unmountJobBox();
    unmountRestartBox();
    // A send still waiting for its answer must still come off the kept job when it's accepted.
    configureRaiser({ ...idleRaiserHooks, onResult: noteResult });
}
