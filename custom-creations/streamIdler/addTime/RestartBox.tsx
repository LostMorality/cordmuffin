/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { createRoot, useEffect, useRef, useState } from "@webpack/common";
import type { Root } from "react-dom/client";

import { claimPromptNotice, clearSchedule, dismissPrompt, onPrompt, scheduleRestart } from "./friends";
import { notify } from "./job";
import { cl, time } from "./JobBox";
import { restartNow, restartPrompt } from "./scheduler";

const REFRESH_MS = 5000;
const CHOICES: Array<{ label: string; ms: number; }> = [
    { label: "In 15 min", ms: 15 * 60_000 },
    { label: "In 30 min", ms: 30 * 60_000 },
    { label: "In 1 hour", ms: 60 * 60_000 },
    { label: "In 2 hours", ms: 120 * 60_000 }
];
const WATCH_AGAIN = "Your friend may need to click Watch again.";

// Friends mode with "Never interrupt": the heads-up that the stream needs one quick restart, like a pending
// Windows update. Restart now, pick a time, or dismiss it for this Go Live.
function RestartCard() {
    const [, rerender] = useState(0);
    const [picking, setPicking] = useState(false);
    const wasShown = useRef(false);

    useEffect(() => {
        const off = onPrompt(() => rerender(n => n + 1));
        const id = setInterval(() => rerender(n => n + 1), REFRESH_MS);
        return () => {
            off();
            clearInterval(id);
        };
    }, []);

    const now = Date.now();
    const p = restartPrompt(now);

    // One notification when the box first comes up, in case Discord isn't in front.
    useEffect(() => {
        // A failed quick restart already sent its own notification.
        if (p.show && !p.restarting && !p.scheduledAt && !p.quickFailed && !wasShown.current && claimPromptNotice())
            notify("Your stream needs a quick restart to keep adding time. Check the box at the top of Discord.");
        wasShown.current = p.show;
        if (!p.show) setPicking(false);
    }, [p.show]);

    if (!p.show) return null;

    let title = "Stream restart needed";
    let text: string;
    if (p.restarting) {
        title = "Restarting your stream";
        text = `Back in a few seconds. ${WATCH_AGAIN}`;
    } else if (p.scheduledAt) {
        title = "Stream restart scheduled";
        text = `Your stream restarts for a second at ${time(p.scheduledAt)}. ${WATCH_AGAIN}`;
    } else if (p.quickFailed) {
        text = `The quick restart didn't work: ${p.quickFailed}`;
    } else if (p.expiresAt != null && p.expiresAt > now) {
        text = `Time stops being added at ${time(p.expiresAt)} unless your stream restarts for a second. ${WATCH_AGAIN}`;
    } else {
        text = `No time is being added until your stream restarts for a second. ${WATCH_AGAIN}`;
    }

    function restart() {
        setPicking(false);
        void restartNow();
    }

    function pick(ms: number) {
        setPicking(false);
        scheduleRestart(Date.now() + ms);
    }

    return (
        <div className={cl("restart")} role="alertdialog" aria-label={title}>
            <div className={cl("job-title")}>{title}</div>
            <div className={cl("job-text")}>{text}</div>
            {!p.restarting && (
                <div className={cl("restart-actions")}>
                    {picking
                        ? (
                            <>
                                {CHOICES.map(c => (
                                    <Button key={c.label} size="small" variant="secondary" onClick={() => pick(c.ms)} title={`Restart your stream ${c.label.toLowerCase()}.`}>
                                        {c.label}
                                    </Button>
                                ))}
                                <Button size="small" variant="secondary" onClick={() => setPicking(false)}>Back</Button>
                            </>
                        )
                        : p.scheduledAt
                            ? (
                                <>
                                    <Button size="small" onClick={restart} title="Restart your stream right now.">Restart now</Button>
                                    <Button size="small" variant="secondary" onClick={clearSchedule} title="Don't restart at the set time.">Cancel restart</Button>
                                </>
                            )
                            : (
                                <>
                                    <Button size="small" onClick={restart} title="Restart your stream right now.">Restart now</Button>
                                    <Button size="small" variant="secondary" onClick={() => setPicking(true)} title="Pick a time to restart.">Schedule</Button>
                                    <Button size="small" variant="secondary" onClick={dismissPrompt} title="Hide this until your next Go Live.">Dismiss</Button>
                                </>
                            )}
                </div>
            )}
        </div>
    );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

export function mountRestartBox() {
    if (root) return;
    container = document.createElement("div");
    container.id = "vc-ast-restart-container";
    document.body.append(container);
    root = createRoot(container);
    root.render(<ErrorBoundary noop><RestartCard /></ErrorBoundary>);
}

export function unmountRestartBox() {
    root?.unmount();
    container?.remove();
    root = null;
    container = null;
}
