/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classes } from "@utils/misc";
import { GuildStore, NavigationRouter, useEffect, useReducer } from "@webpack/common";

import { CloneJob, useJobState } from "../job";
import type { JobState, LogStatus } from "../types";
import { cl, formatDuration, getPreviewUrl, isLottie } from "../utils";
import { GuildIcon } from "./GuildIcon";

const MAX_RENDERED_LOG = 300;

const STATUS_LABEL: Record<LogStatus, string> = {
    success: "Cloned",
    skipped: "Skipped",
    failed: "Failed",
    info: "Info"
};

function headline(state: JobState) {
    switch (state.status) {
        case "running":
            return state.waitingUntil
                ? `Rate limited by Discord. Resuming in ${formatDuration(state.waitingUntil - Date.now())}`
                : `Cloning… ${state.processed} / ${state.total}`;
        case "done":
            return `Finished in ${formatDuration((state.finishedAt ?? Date.now()) - state.startedAt)}`;
        case "cancelled":
            return "Cancelled";
        case "error":
            return `Stopped: ${state.fatal}`;
    }
}

export function ProgressStep({ job, onNavigate }: { job: CloneJob; onNavigate(): void; }) {
    const state = useJobState(job)!;
    const [, tick] = useReducer((x: number) => x + 1, 0);

    useEffect(() => {
        if (!state.waitingUntil) return;
        const id = setInterval(tick, 1000);
        return () => clearInterval(id);
    }, [state.waitingUntil]);

    const pct = state.total ? Math.round((state.processed / state.total) * 100) : 100;
    const log = state.log.slice(-MAX_RENDERED_LOG).reverse();

    return (
        <div className={cl("progress")}>
            <div className={cl("progress-head")}>
                <div className={classes(cl("progress-title"), state.status === "error" && cl("plan-warn"))}>{headline(state)}</div>
                <div className={cl("progress-bar")} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                    <div
                        className={classes(cl("progress-fill"), state.waitingUntil != null && cl("progress-fill-waiting"))}
                        style={{ width: `${pct}%` }}
                    />
                </div>
                <div className={cl("stats")}>
                    <span className={classes(cl("stat"), cl("stat-success"))}>{state.succeeded} cloned</span>
                    <span className={classes(cl("stat"), cl("stat-skipped"))}>{state.skipped} skipped</span>
                    <span className={classes(cl("stat"), cl("stat-failed"))}>{state.failed} failed</span>
                    <span className={cl("stat")}>{state.total - state.processed} remaining</span>
                </div>
            </div>

            {state.current && (
                <div className={cl("current")}>
                    {!isLottie(state.current) && <img className={cl("inspector-img")} src={getPreviewUrl(state.current, 64)} alt="" />}
                    <div className={cl("inspector-text")}>
                        <div className={cl("inspector-name")}>{state.current.kind === "emoji" ? `:${state.current.name}:` : state.current.name}</div>
                        <div className={cl("inspector-sub")}>{state.waitingUntil ? "Waiting for the rate limit…" : "Uploading…"}</div>
                    </div>
                </div>
            )}

            {state.destinations.length > 0 && (
                <div className={cl("dest-chips")}>
                    {state.destinations.map(d => (
                        <button
                            key={d.id}
                            className={cl("dest-chip")}
                            title={`Go to ${d.name}`}
                            onClick={() => {
                                NavigationRouter.transitionToGuild(d.id);
                                onNavigate();
                            }}
                        >
                            <GuildIcon guild={GuildStore.getGuild(d.id) ?? null} size={20} />
                            <span>{d.name}</span>
                            {d.created && <span className={cl("chip-tag")}>NEW</span>}
                        </button>
                    ))}
                </div>
            )}

            <div className={cl("log")}>
                {log.map(entry => (
                    <div key={entry.id} className={classes(cl("log-row"), cl(`log-${entry.status}`))}>
                        <span className={cl("log-status")}>{STATUS_LABEL[entry.status]}</span>
                        {entry.item && !isLottie(entry.item)
                            ? <img className={cl("log-img")} src={getPreviewUrl(entry.item, 32)} alt="" loading="lazy" />
                            : <span className={cl("log-img")} />}
                        <span className={cl("log-name")}>{entry.item?.name ?? ""}</span>
                        <span className={cl("log-message")}>{entry.message}</span>
                    </div>
                ))}
            </div>
        </div>
    );
}
