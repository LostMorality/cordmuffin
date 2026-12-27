/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { currentNotice, noticesQueue, popNotice, showNotice } from "@api/Notices";
import { type NotificationData, showNotification } from "@api/Notifications";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Divider } from "@components/Divider";
import { FormSwitch } from "@components/FormSwitch";
import { Heading } from "@components/Heading";
import { UpdaterIcon } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import { SettingsTab, wrapTab } from "@components/settings/tabs/BaseTab";
import SettingsPlugin from "@plugins/_core/settings";
import { Logger } from "@utils/Logger";
import { Margins } from "@utils/margins";
import { removeFromArray } from "@utils/misc";
import { relaunch } from "@utils/native";
import { promptToRestart } from "@utils/promptToRestart";
import definePlugin, { OptionType, type PluginNative } from "@utils/types";
import { React, Select, SettingsRouter } from "@webpack/common";

import type { ChangelogSection, CheckResult, Info, UpdateResult } from "./native";
import { showFreeNotice } from "./freeNotice";

const Native = VencordNative.pluginHelpers.CordmuffinUpdater as PluginNative<typeof import("./native")>;
const logger = new Logger("CordmuffinUpdater");

const PAGE_KEY = "cordmuffin_updater";
const FIRST_CHECK_MS = 20_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
// After a failed check (GitHub's hourly limit, no internet) the next try comes sooner than the usual 6 hours.
const RETRY_MS = 60 * 60_000;

type Phase = "idle" | "checking" | "upToDate" | "available" | "updating" | "updated" | "error" | "unsupported";

interface Status {
    phase: Phase;
    what: string[];
    message: string;
    checkedAt: number;
    info: Info | null;
    // Changelog lines that come with the update that's ready or just installed.
    whatsNew: ChangelogSection[];
}

let status: Status = { phase: "idle", what: [], message: "", checkedAt: 0, info: null, whatsNew: [] };
const listeners = new Set<() => void>();
let firstTimer: ReturnType<typeof setTimeout> | undefined;
let interval: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let notice: string | undefined;
let failureShown = false;
let started = false;
// A finished update waits for a restart; later checks keep saying so.
let restartPending = false;

function setStatus(next: Partial<Status>) {
    status = { ...status, ...next };
    listeners.forEach(l => l());
}

function joinNames(names: string[]) {
    if (names.length < 2) return names.join("");
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const pluginNames: Record<string, string> = {
    gametimespoof: "Game Browser",
    gameidler: "Game Browser (GameIdler)",
    muffinshelf: "Muffinshelf",
    questrunner: "QuestRunner",
    streamtimefarmer: "StreamTimeFarmer",
    streamidler: "StreamIdler",
    dictation: "Dictation",
    cordmuffinupdater: "CordmuffinUpdater",
    badgetierviewer: "BadgeTierViewer",
    customrpcshare: "CustomRPCShare",
    greetstickerpickerplus: "GreetStickerPicker+",
    officialcustomtypingindicator: "OfficialCustomTypingIndicator",
    platformspooferplus: "PlatformSpoofer+",
    shrinkuploads: "ShrinkUploads",
    discrubloader: "Discrub Loader",
    hideclientbadges: "HideClientBadges",
    noquestsonstartup: "NoQuestsOnStartup",
    pluginpresets: "PluginPresets",
    profileimages: "ProfileImages",
    ransom: "Ransom",
    translateitall: "TranslateItAll",
    autocorrect: "Autocorrect",
    soundboardcloner: "SoundboardCloner",
    hdrstreamfix: "HDRStreamFix",
    bulkexpressioncloner: "BulkExpressionCloner",
    smokescreen: "Smokescreen",
};
const prettyName = (name: string) => pluginNames[name.toLowerCase()] ?? name;
// Renamed plugins, new folder to old, so changelog lines written under the old name still show.
const renamedFrom: Record<string, string> = { gameidler: "gametimespoof", streamidler: "streamtimefarmer" };
// Every plugin in custom-creations/, so changelog lines about one can be hidden from people who don't have it.
const cordmuffinPlugins = ["autocorrect", "badgeTierViewer", "bulkExpressionCloner", "cordmuffinUpdater", "customRPCShare", "dictation", "discrubLoader", "gameIdler", "gameTimeSpoof", "greetStickerPickerPlus", "hdrStreamFix", "hideClientBadges", "muffinshelf", "noQuestsOnStartup", "officialCustomTypingIndicator", "platformSpooferPlus", "pluginPresets", "profileImages", "questRunner", "ransom", "shrinkUploads", "smokescreen", "soundboardCloner", "streamIdler", "streamTimeFarmer", "translateItAll"];

const EQUICORD_EVERY: Record<string, number> = { daily: 24 * 60 * 60_000, weekly: 7 * 24 * 60 * 60_000 };

// When Equicord's own changes may go in, if Equicord updates are on. Equicord changes several times a day, so by
// default they wait until the last build is a day old; plugin and installer fixes always go out right away and take
// the newest Equicord along. A check started with "Check now" offers everything.
function equicordDueAt(r: CheckResult) {
    const mode = settings.store.equicordUpdates;
    if (mode === "always") return 0;
    if (mode === "withPlugins") return Infinity;
    const built = Date.parse(r.builtAt ?? "");
    return Number.isNaN(built) ? 0 : built + (EQUICORD_EVERY[mode] ?? EQUICORD_EVERY.daily);
}

function describe(r: CheckResult, auto: boolean) {
    const fixes = [
        ...(r.changedPlugins ?? []).map(prettyName),
        ...(r.changedMuffinshelf ?? []),
        ...(r.installer ? [`the installer (v${r.installer})`] : []),
    ];
    const dueAt = equicordDueAt(r);
    // A half-finished earlier update is rebuilt right away, whatever the Equicord schedule says.
    const equicordNow = !!r.repair || (!!r.equicordOutdated && (!auto || fixes.length > 0 || Date.now() >= dueAt));
    return {
        what: equicordNow ? ["Equicord", ...fixes] : fixes,
        heldBack: r.equicordOutdated && !equicordNow ? dueAt : 0,
    };
}

function heldBackLine(dueAt: number) {
    if (dueAt === Infinity) return "Equicord has newer changes; they're added together with the next plugin update.";
    return `Equicord has newer changes; they're added after ${new Date(dueAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}.`;
}

const equicordOptions = [
    { label: "Once a day", value: "daily", default: true },
    { label: "Once a week", value: "weekly" },
    { label: "On every change", value: "always" },
    { label: "With plugin updates", value: "withPlugins" },
];

// Shown on the Cordmuffin Updater page in Equicord's settings, not in the plugin list.
const settings = definePluginSettings({
    checkForUpdates: {
        type: OptionType.BOOLEAN,
        description: "Look for updates when Discord starts and every 6 hours.",
        default: true,
        hidden: true,
        onChange: (v: boolean) => v ? schedule() : unschedule(),
    },
    autoUpdate: {
        type: OptionType.BOOLEAN,
        description: "Install updates by themselves in the background.",
        default: true,
        hidden: true,
    },
    // Off by default: updates cover cordmuffin's own plugins and the installer, and leave Equicord as it is.
    updateEquicord: {
        type: OptionType.BOOLEAN,
        description: "Also update Equicord itself.",
        default: false,
        hidden: true,
    },
    equicordUpdates: {
        type: OptionType.SELECT,
        description: "How often Equicord's own changes are installed.",
        options: equicordOptions,
        hidden: true,
    },
    muffinshelfUpdates: {
        type: OptionType.BOOLEAN,
        description: "Also update plugins installed with Muffinshelf.",
        default: true,
        hidden: true,
    },
    // When a check last reached GitHub, so the page can say so after a restart too.
    lastChecked: {
        type: OptionType.NUMBER,
        description: "When updates were last checked.",
        default: 0,
        hidden: true,
    },
});

// Timers, the notice bar and buttons don't await these, so nothing they throw goes unhandled.
const run = (task: Promise<unknown>) => void task.catch(e => logger.error("Unexpected error:", e));

function notify(data: NotificationData) {
    run(showNotification(data));
}

function confirmRestart() {
    promptToRestart("relaunch", {
        title: "Restart Discord?",
        subtitle: "The Cordmuffin update is used after a restart. Calls, streams and unsent messages are dropped.",
        confirmText: "Restart now",
        cancelText: "Later",
    });
}

function retryLater() {
    if (!started || !settings.store.checkForUpdates) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => run(checkNow(true)), RETRY_MS);
}

async function checkNow(auto: boolean) {
    if (!started || status.phase === "checking" || status.phase === "updating") return;
    // Closed with its X, the bar is gone without us knowing; a later check may show it again.
    if (notice !== undefined && currentNotice?.[1] !== notice && !noticesQueue.some(n => n[1] === notice)) notice = undefined;
    const before = { phase: status.phase, message: status.message };
    setStatus({ phase: "checking", message: "" });
    let r: CheckResult;
    try {
        r = await Native.check(settings.store.muffinshelfUpdates, settings.store.updateEquicord);
    } catch (e) {
        r = { supported: true, error: String(e) };
    }
    // Stopped while GitHub was being asked: nothing more may start.
    if (!started) {
        setStatus({ phase: "idle" });
        return;
    }
    // Checking was turned off meanwhile: an automatic check may not go on to update anything.
    if (auto && !settings.store.checkForUpdates) {
        setStatus(before);
        return;
    }
    if (!r.supported) {
        setStatus({ phase: "unsupported", message: r.reason ?? "", info: r });
        return;
    }
    setStatus({ info: r });
    if (r.error) {
        logger.warn("Update check failed:", r.error);
        setStatus({ phase: "error", message: r.error });
        if (auto) retryLater();
        return;
    }
    settings.store.lastChecked = Date.now();
    setStatus({ checkedAt: settings.store.lastChecked });

    const { what, heldBack } = describe(r, auto);
    if (!what.length) {
        closeNotice();
        if (restartPending) setStatus({ phase: "updated" });
        else setStatus({ phase: "upToDate", what: [], whatsNew: [], message: heldBack ? heldBackLine(heldBack) : "" });
        return;
    }
    setStatus({ phase: "available", what, whatsNew: r.whatsNew ?? [] });
    if (settings.store.autoUpdate) {
        await updateNow(auto);
    } else if (auto && notice === undefined) {
        notice = `A Cordmuffin update is ready: ${joinNames(what)}.`;
        showNotice(notice, "Update now", () => run(updateNow(false)));
    }
}

// Discord's notice bar doesn't close by itself when its button is clicked.
function closeNotice() {
    if (notice === undefined) return;
    if (currentNotice?.[1] === notice) popNotice();
    else {
        const i = noticesQueue.findIndex(n => n[1] === notice);
        if (i !== -1) noticesQueue.splice(i, 1);
    }
    notice = undefined;
}

async function updateNow(auto: boolean) {
    // A check that's still running would overwrite the status; it starts the update itself if there is one.
    if (!started || status.phase === "updating" || status.phase === "checking") return;
    closeNotice();
    setStatus({ phase: "updating", message: "" });
    let r: UpdateResult;
    try {
        r = await Native.runUpdate(settings.store.muffinshelfUpdates, settings.store.updateEquicord);
    } catch (e) {
        r = { ok: false, error: String(e) };
    }
    Native.getInfo().then(info => setStatus({ info })).catch(() => { });

    if (!r.ok) {
        logger.error("Update failed:", r.error);
        setStatus({ phase: "error", message: r.error ?? "The update failed." });
        // Automatic retries that keep failing only say so once, until an update works again.
        if (!auto || !failureShown) {
            failureShown = true;
            notify({
                title: "Cordmuffin couldn't update",
                body: `${r.error ?? "Something went wrong."}${r.partial ? "" : " Discord keeps the version it has."} Click for details.`,
                onClick: openSettings,
            });
        }
        if (auto) retryLater();
        return;
    }
    failureShown = false;
    const skipped = r.skipped?.length ? ` ${joinNames(r.skipped)} stayed on the old version, because the new one doesn't build.` : "";
    if (r.upToDate) {
        setStatus(restartPending ? { phase: "updated" } : { phase: "upToDate", what: [], whatsNew: [], message: skipped.trim() });
        return;
    }

    const updated = r.updated?.length ? r.updated.map(prettyName) : status.what.filter(n => !r.skipped?.includes(n));
    const what = updated.length ? updated : ["Cordmuffin"];
    if (!r.needsRestart) {
        // An earlier update in this session may still be waiting for a restart.
        if (restartPending) {
            setStatus({ phase: "updated", what, message: skipped.trim() });
            notify({ title: "Cordmuffin updated", body: `Updated ${joinNames(what)}.${skipped} An earlier update still needs a restart: click here to restart Discord, or it's used the next time Discord starts.`, onClick: confirmRestart });
            return;
        }
        setStatus({ phase: "upToDate", what: [] });
        notify({ title: "Cordmuffin updated", body: `Updated ${joinNames(what)}. Nothing else to do.`, onClick: openSettings });
        return;
    }
    restartPending = true;
    setStatus({ phase: "updated", what, message: skipped.trim() });
    notify({
        title: "Cordmuffin updated",
        body: `Updated ${joinNames(what)}.${skipped} Click here to restart Discord and use the new version, or it's used the next time Discord starts.`,
        onClick: confirmRestart,
    });
}

function openSettings() {
    SettingsRouter.openUserSettings(`${PAGE_KEY}_panel`);
}

function schedule() {
    unschedule();
    // Settings change handlers also run while the plugin is turned off.
    if (!started || !settings.store.checkForUpdates) return;
    firstTimer = setTimeout(() => run(checkNow(true)), FIRST_CHECK_MS);
    // While a finished update waits for a restart, there's nothing more to fetch.
    interval = setInterval(() => {
        if (!restartPending) run(checkNow(true));
    }, CHECK_EVERY_MS);
}

function unschedule() {
    clearTimeout(firstTimer);
    clearTimeout(retryTimer);
    clearInterval(interval);
    firstTimer = interval = retryTimer = undefined;
}

function ago(time: number) {
    const minutes = Math.round((Date.now() - time) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.round(hours / 24);
    return `${days} days ago`;
}

const when = (time: number) => `${new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} (${ago(time)})`;

// Lines about one of cordmuffin's plugins ("QuestRunner: ...") only show for people who have that plugin.
function relevant(sections: ChangelogSection[], installed: string[]) {
    const names = installed.flatMap(n => {
        const old = renamedFrom[n.toLowerCase()];
        return old ? [n, old] : [n];
    });
    const have = new Set(names.flatMap(n => [n, prettyName(n)]).map(n => n.toLowerCase()));
    const known = new Set([...cordmuffinPlugins, ...Object.keys(pluginNames), ...Object.values(pluginNames)].map(n => n.toLowerCase()));
    return sections
        .map(s => ({
            ...s,
            items: s.items.filter(item => {
                const subject = /^([^:]{1,40}):\s/.exec(item)?.[1].trim().toLowerCase();
                // Announcements ("New plugin: X. ...") have no plugin as their subject, so everyone sees them.
                return !subject || !known.has(subject) || have.has(subject);
            }),
        }))
        .filter(s => s.items.length);
}

// Lines under a "### New plugins" heading arrive as "New plugins: ..." (same test as native.ts).
const isNewPluginLine = (item: string) => /^New plugins?:\s/i.test(item);

// New plugins go above every other change, in one "New plugins" group, newest first.
function newPluginsFirst(sections: ChangelogSection[]): ChangelogSection[] {
    const added = sections.flatMap(s => s.items.filter(isNewPluginLine).map(i => i.replace(/^New plugins?:\s*/i, "")));
    if (!added.length) return sections;
    const rest = sections
        .map(s => ({ ...s, items: s.items.filter(i => !isNewPluginLine(i)) }))
        .filter(s => s.items.length);
    return [{ title: "New plugins", items: added }, ...rest];
}

function Changelog({ title, sections }: { title: string; sections: ChangelogSection[]; }) {
    return (
        <Card className={Margins.top8} defaultPadding>
            <Heading tag="h4">{title}</Heading>
            {sections.map(s => (
                <div key={s.title} className={Margins.top8}>
                    <Paragraph weight="semibold">{s.title}</Paragraph>
                    {s.items.map((item, i) => <Paragraph key={i}>{"• "}{item}</Paragraph>)}
                </div>
            ))}
        </Card>
    );
}

function statusLine(s: Status, autoChecks: boolean) {
    switch (s.phase) {
        case "idle":
            if (!autoChecks) return "Automatic checks are off. Check now still looks for updates.";
            return s.checkedAt > 0 ? "A new check runs shortly after Discord starts." : "Hasn't checked yet. The first check runs shortly after Discord starts.";
        case "checking": return "Checking for updates...";
        case "upToDate": return s.message ? `Everything else is up to date. ${s.message}` : "Everything is up to date.";
        case "available": return `Update ready: ${joinNames(s.what)}.`;
        case "updating": return `Updating${s.what.length ? ` ${joinNames(s.what)}` : ""}. This takes a minute or two and Discord keeps working meanwhile.`;
        case "updated": return `Updated ${joinNames(s.what)}. Restart Discord to use the new version.${s.message ? ` ${s.message}` : ""}`;
        case "error": return `The last check or update didn't work: ${s.message}`;
        case "unsupported": return s.message;
    }
}

const SETTING_KEYS = ["checkForUpdates", "autoUpdate", "updateEquicord", "equicordUpdates", "muffinshelfUpdates"] as const;

function UpdaterPage() {
    const [, tick] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => {
        listeners.add(tick);
        const id = setInterval(tick, 30_000);
        if (!status.info) Native.getInfo().then(info => setStatus({ info })).catch(() => { });
        return () => {
            listeners.delete(tick);
            clearInterval(id);
        };
    }, []);
    const prefs = settings.use([...SETTING_KEYS]);

    const s = status;
    const busy = s.phase === "checking" || s.phase === "updating";
    const info = s.info?.supported ? s.info : null;
    const variant = s.phase === "error" ? "warning" : s.phase === "updated" ? "success" : "primary";
    const installedPlugins = info?.plugins ?? [];
    const pending = ["available", "updating", "updated"].includes(s.phase) ? newPluginsFirst(relevant(s.whatsNew, installedPlugins)) : [];
    const recent = newPluginsFirst(relevant(info?.changelog ?? [], installedPlugins));

    return (
        <SettingsTab>
            <Heading className={Margins.top16}>Update Preferences</Heading>
            <Paragraph className={Margins.bottom20}>
                Keeps cordmuffin's plugins, your Muffinshelf plugins and the Cordmuffin installer up to date. Equicord itself
                stays on the version you have unless you turn on Equicord updates below.
            </Paragraph>

            <div className="vc-settings-switches">
                <FormSwitch
                    title="Check for updates"
                    description="Look for new versions when Discord starts and every 6 hours. Turn this off to stop all Cordmuffin updates; Check now below still works."
                    value={prefs.checkForUpdates}
                    onChange={(v: boolean) => prefs.checkForUpdates = v}
                    hideBorder
                />
                <FormSwitch
                    title="Automatically update"
                    description="Install updates by themselves in the background while Discord keeps running. When off, you get an Update now button instead. Restart Discord to use the new version."
                    value={prefs.autoUpdate}
                    onChange={(v: boolean) => prefs.autoUpdate = v}
                    disabled={!prefs.checkForUpdates}
                    hideBorder
                />
                <FormSwitch
                    title="Muffinshelf updates"
                    description="Also update the plugins you installed with Muffinshelf, from the GitHub repos they came from."
                    value={prefs.muffinshelfUpdates}
                    onChange={(v: boolean) => prefs.muffinshelfUpdates = v}
                    hideBorder
                />
            </div>

            <Heading className={Margins.top20}>Equicord updates</Heading>
            <Paragraph className={Margins.bottom8}>
                Equicord's own updater is switched off in Cordmuffin builds, because it would swap in the official Equicord
                and drop these plugins. Turn this on to update Equicord from here instead.
            </Paragraph>
            <div className="vc-settings-switches">
                <FormSwitch
                    title="Also update Equicord"
                    description="Equicord changes several times a day, so its changes wait as long as you pick below. When a plugin or installer update comes, the newest Equicord comes along with it."
                    value={prefs.updateEquicord}
                    onChange={(v: boolean) => prefs.updateEquicord = v}
                    hideBorder
                />
            </div>
            <Paragraph className={Margins.bottom8} color="text-subtle">
                How often Equicord's own changes go in. On every change can mean a restart several times a day; with plugin
                updates waits for the next cordmuffin plugin or installer update.
            </Paragraph>
            <Select
                options={equicordOptions}
                closeOnSelect
                isDisabled={!prefs.updateEquicord}
                select={(v: string) => prefs.equicordUpdates = v}
                isSelected={(v: string) => v === prefs.equicordUpdates}
                serialize={(v: string) => v}
            />

            <Divider className={Margins.top20} />

            <Heading className={Margins.top20}>Updates</Heading>
            <Card variant={variant} className={Margins.top8} defaultPadding>
                <Paragraph>{statusLine(s, prefs.checkForUpdates)}</Paragraph>
                <Paragraph color="text-subtle">
                    {s.checkedAt > 0 ? `Last checked ${ago(s.checkedAt)}.` : "Not checked yet."}
                    {info?.builtAt && !Number.isNaN(Date.parse(info.builtAt)) ? ` Last updated ${when(Date.parse(info.builtAt))}.` : ""}
                </Paragraph>
                {s.phase !== "unsupported" && (
                    <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                        {s.phase === "updated" || restartPending
                            ? <Button size="small" onClick={relaunch}>Restart Discord</Button>
                            : s.phase === "available"
                                ? <Button size="small" disabled={busy} onClick={() => run(updateNow(false))}>Update now</Button>
                                : null}
                        <Button size="small" variant="secondary" disabled={busy} onClick={() => run(checkNow(false))}>
                            {s.phase === "checking" ? "Checking..." : "Check now"}
                        </Button>
                    </div>
                )}
            </Card>
            {pending.length > 0
                ? <Changelog title={s.phase === "updated" ? "What's new in this update" : "What's new"} sections={pending} />
                : recent.length > 0 && <Changelog title="Recent changes" sections={recent} />}
            {info && (
                <Card className={Margins.top8} defaultPadding>
                    <Heading tag="h4">What's installed</Heading>
                    <Paragraph>Installer v{info.version || "unknown"}, Equicord {info.equicord?.slice(0, 7) || "unknown"}{info.cordmuffin ? `, cordmuffin ${info.cordmuffin.slice(0, 7)}` : ""}.</Paragraph>
                    <Paragraph>Kept up to date: {joinNames([...(prefs.updateEquicord ? ["Equicord"] : []), ...(info.plugins ?? []).map(prettyName), ...(prefs.muffinshelfUpdates ? info.muffinshelf ?? [] : []), "the installer"])}.</Paragraph>
                </Card>
            )}

            <Divider className={Margins.top20} />

            <Heading className={Margins.top20}>How it works</Heading>
            <Paragraph className={Margins.bottom8}>
                Plugins are built into Equicord, so an update rebuilds it in the background with the Cordmuffin installer, the
                same way Equicord updates a copy built from its own source. With Equicord updates off, the rebuild uses the
                Equicord you already have. Discord keeps running, and the new version is used from the next start.
            </Paragraph>
            <Paragraph className={Margins.bottom8}>
                Your other plugins, themes and settings stay as they are. Before a plugin is replaced, its old copy is saved in
                %LOCALAPPDATA%\Cordmuffin\plugin-backups. If a Muffinshelf plugin's new version doesn't build, it stays on
                the old one and everything else still updates. If an update fails, Discord keeps the version it has (the
                message says so when the new files were only partly put in place, and the next update finishes it). The
                details are in %LOCALAPPDATA%\Cordmuffin\update.log.
            </Paragraph>
            <Paragraph color="text-subtle">
                It talks to GitHub (api.github.com, codeload.github.com, and github.com and
                release-assets.githubusercontent.com for new installer releases), including the repos your Muffinshelf
                plugins came from, plus nodejs.org and registry.npmjs.org while it builds.
            </Paragraph>
        </SettingsTab>
    );
}

export default definePlugin({
    name: "CordmuffinUpdater",
    description: "Keeps Cordmuffin up to date: checks for new versions of cordmuffin's plugins, your Muffinshelf plugins and the installer (and Equicord, if you turn that on), and installs them in the background.",
    authors: [{ name: "nolifepops", id: 221807880053981184n }],
    // Always on and kept out of the plugin list; its switches live on the Cordmuffin Updater settings page.
    required: true,
    hidden: true,
    settings,
    checkNow: () => checkNow(false),
    updateNow: () => updateNow(false),
    getStatus: () => status,
    openSettings,

    start() {
        void showFreeNotice();
        started = true;
        status.checkedAt = settings.store.lastChecked ?? 0;
        SettingsPlugin.customEntries.push({
            key: PAGE_KEY,
            title: "Cordmuffin Updater",
            Component: wrapTab(UpdaterPage, "Cordmuffin Updater"),
            Icon: UpdaterIcon,
        });
        schedule();
    },

    stop() {
        started = false;
        removeFromArray(SettingsPlugin.customEntries, e => e.key === PAGE_KEY);
        unschedule();
        closeNotice();
    },
});
