/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { classes } from "@utils/misc";
import type { ModalAction, RenderModalProps } from "@vencord/discord-types";
import { GuildStore, Modal, openModalLazy, showToast, useCallback, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import { fetchGuildStickers, logger } from "../api";
import { CloneJob, getActiveJob, getRunningJob, startJob, useJobState } from "../job";
import { getDefaultOptions, rememberOptions, settings } from "../settings";
import type { CloneOptions, DestinationChoice, Expression, StickerItem } from "../types";
import { buildSourceGroups, cl, countBySlot, getGuildEmojiItems, getGuildStickerItems, isBehindGlass, isLottie, itemKey, sanitizeServerName, slotKindOf } from "../utils";
import { DestinationStep } from "./DestinationStep";
import { PickerStep, PickerTab } from "./PickerStep";
import { ProgressStep } from "./ProgressStep";

type Step = "pick" | "destination" | "progress";

export interface ClonerModalInit {
    focusGuildId?: string | null;
    selectAllFromGuildId?: string | null;
    preselect?: Expression[];
    extras?: Expression[];
    step?: Step;
    tab?: PickerTab;
}

const SLOT_ORDER = { static: 0, animated: 1, sticker: 2 } as const;

function orderForUpload(items: Expression[]) {
    return [...items].sort((a, b) => SLOT_ORDER[slotKindOf(a)] - SLOT_ORDER[slotKindOf(b)]);
}

function ClonerModal({ modalProps, init, preloadedStickers, preselect }: {
    modalProps: RenderModalProps;
    init: ClonerModalInit;
    preloadedStickers: Record<string, StickerItem[]>;
    preselect: Expression[];
}) {
    const groups = useMemo(() => buildSourceGroups([...(init.extras ?? []), ...preselect]), []);

    const [loadedStickers, setLoadedStickers] = useState(preloadedStickers);
    const [loadingStickers, setLoadingStickers] = useState<ReadonlySet<string>>(() => new Set());
    const [selection, setSelection] = useState(
        () => new Map(preselect.filter(i => !isLottie(i)).map(i => [itemKey(i), i] as const))
    );

    const [job, setJob] = useState<CloneJob | null>(() => getRunningJob() ?? (init.step === "progress" ? getActiveJob() : null));
    const jobState = useJobState(job);
    const [step, setStep] = useState<Step>(() => job ? "progress" : init.step ?? "pick");

    const [destination, setDestination] = useState<DestinationChoice | null>(null);
    const [options, setOptions] = useState<CloneOptions>(getDefaultOptions);

    const rootRef = useRef<HTMLDivElement>(null);
    const { glassMode } = settings.use(["glassMode"]);
    const [detectedGlass, setDetectedGlass] = useState(false);
    useLayoutEffect(() => {
        if (glassMode === "auto" && rootRef.current) setDetectedGlass(isBehindGlass(rootRef.current));
    }, [glassMode]);
    const glass = glassMode === "on" || (glassMode === "auto" && detectedGlass);

    const needed = useMemo(() => countBySlot(selection.values()), [selection]);
    const running = jobState?.status === "running";
    const otherJobRunning = !!getRunningJob() && getRunningJob() !== job;

    const loadStickers = useCallback(async (guildId: string) => {
        setLoadingStickers(prev => new Set(prev).add(guildId));
        try {
            const stickers = await fetchGuildStickers(guildId);
            setLoadedStickers(prev => ({ ...prev, [guildId]: stickers }));
        } catch (e) {
            logger.error("Failed to load stickers for", guildId, e);
            showToast({ text: "Couldn't load that server's stickers", variant: "critical" });
        } finally {
            setLoadingStickers(prev => {
                const next = new Set(prev);
                next.delete(guildId);
                return next;
            });
        }
    }, []);

    const destinationValid = !!destination && (destination.mode === "existing"
        ? !!GuildStore.getGuild(destination.guildId)
        : sanitizeServerName(destination.name).length >= 2);

    function start() {
        if (!destination || !destinationValid) return;
        try {
            rememberOptions(options);
            const target: DestinationChoice = destination.mode === "create"
                ? { mode: "create", name: sanitizeServerName(destination.name) }
                : destination;
            setJob(startJob(orderForUpload([...selection.values()]), target, options));
            setStep("progress");
        } catch (e: any) {
            showToast({ text: e?.message ?? "Couldn't start cloning", variant: "critical" });
        }
    }

    function restart() {
        setSelection(new Map());
        setDestination(null);
        setJob(null);
        setStep("pick");
    }

    let subtitle: string;
    let actions: ModalAction[];

    switch (step) {
        case "pick":
            subtitle = "Pick the emojis and stickers you want to copy.";
            actions = [
                { text: "Cancel", variant: "secondary", onClick: modalProps.onClose },
                { text: `Next (${selection.size})`, variant: "primary", disabled: !selection.size, onClick: () => setStep("destination") }
            ];
            break;
        case "destination":
            subtitle = "Choose where they should go.";
            actions = [
                { text: "Back", variant: "secondary", onClick: () => setStep("pick") },
                { text: "Start Cloning", variant: "primary", disabled: !destinationValid || !selection.size || otherJobRunning, onClick: start }
            ];
            break;
        case "progress":
            subtitle = running ? "You can close this window. Cloning continues in the background." : "Done.";
            actions = running
                ? [
                    { text: "Hide", variant: "secondary", onClick: modalProps.onClose },
                    { text: "Cancel Clone", variant: "critical-primary", onClick: () => job?.cancel() }
                ]
                : [
                    { text: "Clone More", variant: "secondary", onClick: restart },
                    { text: "Close", variant: "primary", onClick: modalProps.onClose }
                ];
            break;
    }

    return (
        <Modal {...modalProps} size="xl" title="Clone Expressions" subtitle={subtitle} actions={actions}>
            <div ref={rootRef} className={classes(cl("root"), glass && cl("glass"))}>
                <ErrorBoundary>
                    {step === "pick" && (
                        <PickerStep
                            groups={groups}
                            loadedStickers={loadedStickers}
                            loadingStickers={loadingStickers}
                            onLoadStickers={loadStickers}
                            selection={selection}
                            setSelection={setSelection}
                            focusGuildId={init.focusGuildId ?? init.selectAllFromGuildId ?? preselect[0]?.sourceGuildId ?? null}
                            initialTab={init.tab ?? (preselect.length && preselect.every(i => i.kind === "sticker") ? "sticker" : "emoji")}
                        />
                    )}
                    {step === "destination" && (
                        <DestinationStep
                            needed={needed}
                            destination={destination}
                            setDestination={setDestination}
                            options={options}
                            setOptions={setOptions}
                            busy={otherJobRunning}
                        />
                    )}
                    {step === "progress" && job && <ProgressStep job={job} onNavigate={modalProps.onClose} />}
                </ErrorBoundary>
            </div>
        </Modal>
    );
}

export function openClonerModal(init: ClonerModalInit = {}) {
    return openModalLazy(async () => {
        const preloaded: Record<string, StickerItem[]> = {};
        const preselect = [...(init.preselect ?? [])];

        for (const guildId of new Set([init.focusGuildId, init.selectAllFromGuildId])) {
            if (!guildId || getGuildStickerItems(guildId) !== null) continue;
            try {
                preloaded[guildId] = await fetchGuildStickers(guildId);
            } catch (e) {
                logger.warn("Couldn't preload stickers for", guildId, e);
            }
        }

        if (init.selectAllFromGuildId) {
            const id = init.selectAllFromGuildId;
            preselect.push(...getGuildEmojiItems(id), ...(preloaded[id] ?? getGuildStickerItems(id) ?? []));
        }

        return modalProps => (
            <ClonerModal modalProps={modalProps} init={init} preloadedStickers={preloaded} preselect={preselect} />
        );
    });
}

export function openProgressModal() {
    if (!getActiveJob()) return;
    return openClonerModal({ step: "progress" });
}
