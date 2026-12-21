/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NativeSettings, RendererSettings } from "@main/settings";
import { execFile, execFileSync } from "child_process";
import { app } from "electron";
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "fs";
import { dirname, join } from "path";

import { DISPLAY_PROBE, FAITHFUL_SHADER } from "./shader";

const MODULE = "discord_voice.node";
const BACKUP_SUFFIX = ".hdrfix-orig";
const STALE_SUFFIX = ".hdrfix-old";
const NEW_SUFFIX = ".hdrfix-new";
const MARKER = Buffer.from("HDRStreamFix shader v4");
// Files patched by older versions of the plugin carry this one instead.
const OLD_MARKER = Buffer.from("HDRStreamFix accurate HDR shader");
const TONEMAP_TAG = Buffer.from("shadow_toe");

// Placeholder floats in the compiled shader, in the order of Bake values (see faithful4.hlsl).
const PLACEHOLDERS = [
    2.3456789, // NEG_KNEE
    4.5678912, // ROLL_B
    5.6789123, // USE_SCALE
    1.2345678, // M0
    3.4567891, // C0
    6.1234567, 6.2345678, 6.3456789, // K1 M1 C1
    7.1234567, 7.2345678, 7.3456789, // K2 M2 C2
    8.1234567, 8.2345678, 8.3456789 // K3 M3 C3
].map(v => {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v);
    return b;
});
const EXTRA_SLOTS = 3;
// Discord's scale for a monitor is 80 / its peak; a slot matches within 2% in the shader.
// Keys closer than this can't be told apart reliably, so the second one is left to the default slot.
const KEY_GAP = 1.05;

const NOT_FOUND = "This Discord version looks different, so the fix left it alone.";
const NO_BACKUP = "The saved copy of Discord's original file is missing. Reinstall Discord to undo the fix.";

export type ShaderState = "original" | "patched" | "missing" | "unknown";
export type Source = "windows" | "saved" | "log" | "none";
// default: used for this screen and any screen not matched; matched: has its own slot;
// same: needs exactly what the default does; ambiguous: looks like another screen to Discord, so it gets the default;
// unused: more than four different screens; sdr: no HDR, Discord never uses the HDR path for it; unknown: no data.
export type ScreenRole = "default" | "matched" | "same" | "ambiguous" | "unused" | "sdr" | "unknown";

export interface Screen {
    name: string;
    gpu: string;
    hdr: boolean | null;
    hdrSupported: boolean | null;
    sdrWhite: number | null;
    maxLum: number | null;
    bits: number;
    primary: boolean;
}

export interface ScreenReport extends Screen {
    role: ScreenRole;
}

export interface ShaderStatus {
    state: ShaderState;
    files: number;
    // Identifies the values baked into the installed shader; "old" for a shader from an older plugin version.
    fingerprint: string | null;
    loadedAtStartup: { state: ShaderState; fingerprint: string | null; };
    // The settings a sync used, written the same way as the settings page's own key.
    settingsKey?: string;
    // Discord's file was replaced by something other than this plugin (a Discord update) after it was loaded.
    replaced: boolean;
    screens: ScreenReport[];
    source: Source;
    checkedAt: number;
    fallback: boolean;
    hdrOn: boolean | null;
    rollOff: boolean;
    probeError?: string;
    error?: string;
}

interface FileResult {
    state: ShaderState;
    fingerprint: string | null;
    error?: string;
    // Set when the shader was not found; in an old folder Discord no longer loads that is not worth an error.
    unrecognised?: boolean;
}

interface Detected {
    screens: Screen[];
    source: Source;
    at: number;
    probeError?: string;
}

interface Plan {
    values: number[];
    screens: ScreenReport[];
    fallback: boolean;
    rollOff: boolean;
}

const message = (e: unknown) => String((e as Error)?.message ?? e);
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

// ---------- DXBC container ----------

const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

function md5Block(state: number[], block: Buffer) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
        let f: number, g: number;
        if (i < 16) { f = (b & c) | (~b & d); g = i; }
        else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        f = (f + a + MD5_K[i] + block.readUInt32LE(g * 4)) >>> 0;
        a = d; d = c; c = b;
        const s = MD5_S[(i >> 4) * 4 + (i % 4)];
        b = (b + ((f << s) | (f >>> (32 - s)))) >>> 0;
    }
    return [(state[0] + a) >>> 0, (state[1] + b) >>> 0, (state[2] + c) >>> 0, (state[3] + d) >>> 0];
}

// DXBC containers use MD5 rounds with their own padding layout; D3D rejects shaders whose checksum is wrong.
function dxbcChecksum(blob: Buffer) {
    const data = blob.subarray(20);
    const n = data.length;
    const full = n - (n % 64);
    let state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    for (let i = 0; i < full; i += 64) state = md5Block(state, data.subarray(i, i + 64));

    const rest = data.subarray(full);
    const bits = n * 8;
    const tail = Buffer.alloc(64);
    if (rest.length >= 56) {
        rest.copy(tail);
        tail[rest.length] = 0x80;
        state = md5Block(state, tail);
        tail.fill(0);
        tail.writeUInt32LE(bits >>> 0, 0);
    } else {
        tail.writeUInt32LE(bits >>> 0, 0);
        rest.copy(tail, 4);
        tail[4 + rest.length] = 0x80;
    }
    tail.writeUInt32LE(((bits >>> 2) | 1) >>> 0, 60);
    state = md5Block(state, tail);

    const out = Buffer.alloc(16);
    state.forEach((v, i) => out.writeUInt32LE(v, i * 4));
    return out;
}

function findShader(file: Buffer) {
    for (let pos = file.indexOf("DXBC"); pos >= 0; pos = file.indexOf("DXBC", pos + 4)) {
        if (pos + 32 > file.length) break;
        const size = file.readUInt32LE(pos + 24);
        if (size <= 32 || pos + size > file.length) continue;
        const blob = file.subarray(pos, pos + size);
        // Our replacement keeps the original's constant names, so it carries "shadow_toe" as well.
        const patched = blob.indexOf(MARKER) >= 0 || blob.indexOf(OLD_MARKER) >= 0;
        if ((patched || blob.indexOf(TONEMAP_TAG) >= 0) && blob.subarray(4, 20).equals(dxbcChecksum(blob))) return { pos, blob, patched };
    }
    return null;
}

function readFingerprint(blob: Buffer): string | null {
    const at = blob.indexOf(MARKER) + MARKER.length;
    if (at < MARKER.length) return blob.indexOf(OLD_MARKER) >= 0 ? "old" : null;
    if (at + PLACEHOLDERS.length * 4 > blob.length) return null;
    return blob.toString("hex", at, at + PLACEHOLDERS.length * 4);
}

function bakeValues(values: number[]) {
    const b = Buffer.alloc(PLACEHOLDERS.length * 4);
    values.forEach((v, i) => b.writeFloatLE(v, i * 4));
    return b;
}

// Builds a container exactly `targetSize` bytes long: the faithful shader plus a PRIV chunk holding the marker, the baked values and padding.
function buildReplacement(targetSize: number, values: number[]) {
    const base = Buffer.from(FAITHFUL_SHADER, "base64");
    const baked = bakeValues(values);
    const offsets = PLACEHOLDERS.map(p => {
        const at = base.indexOf(p);
        if (at < 0 || base.indexOf(p, at + 1) >= 0) throw new Error("HDRStreamFix's own files are damaged. Reinstall the plugin.");
        return at;
    });
    offsets.forEach((at, i) => baked.copy(base, at, i * 4, i * 4 + 4));

    const chunkCount = base.readUInt32LE(28);
    const headerEnd = 32 + chunkCount * 4;
    const privData = targetSize - (base.length + 4 + 8);
    if (privData < MARKER.length + baked.length) throw new Error(NOT_FOUND);

    const out = Buffer.alloc(targetSize);
    base.copy(out, 0, 0, 32);
    out.writeUInt32LE(targetSize, 24);
    out.writeUInt32LE(chunkCount + 1, 28);
    for (let i = 0; i < chunkCount; i++) out.writeUInt32LE(base.readUInt32LE(32 + i * 4) + 4, 32 + i * 4);
    out.writeUInt32LE(base.length + 4, 32 + chunkCount * 4);
    base.copy(out, headerEnd + 4, headerEnd);

    const priv = base.length + 4;
    out.write("PRIV", priv, "ascii");
    out.writeUInt32LE(privData, priv + 4);
    MARKER.copy(out, priv + 8);
    baked.copy(out, priv + 8 + MARKER.length);

    dxbcChecksum(out).copy(out, 4);
    return out;
}

// ---------- Discord's voice module files ----------

// Module folders, lowest version first, so the last one is the one Discord loads.
function voiceFolders() {
    const modules = join(dirname(process.execPath), "modules");
    if (!existsSync(modules)) return [];
    return readdirSync(modules)
        .filter(d => d.startsWith("discord_voice"))
        .map(d => ({ version: Number(/-(\d+)$/.exec(d)?.[1] ?? -1), dir: join(modules, d, "discord_voice") }))
        .filter(f => existsSync(f.dir))
        .sort((a, b) => a.version - b.version)
        .map(f => ({ dir: f.dir, file: join(f.dir, MODULE) }));
}

const stalePath = (file: string, tail = "") => `${file}${STALE_SUFFIX}-${Date.now()}${tail}`;

// A swap that stopped between its two renames leaves the folder without the module. Put back the
// original, or else the newest set-aside copy. A half-written .hdrfix-new is never trusted.
function recoverMissing(dir: string) {
    if (existsSync(join(dir, MODULE))) return;
    const names = readdirSync(dir);
    const time = (name: string) => parseInt(name.slice(MODULE.length + STALE_SUFFIX.length + 1), 10) || 0;
    const olds = names
        .filter(n => n.startsWith(MODULE + STALE_SUFFIX) && !n.endsWith("-backup"))
        .sort((a, b) => time(b) - time(a));
    for (const name of [MODULE + BACKUP_SUFFIX, ...olds]) {
        if (!names.includes(name)) continue;
        try {
            if (!findShader(readFileSync(join(dir, name)))) continue;
            renameSync(join(dir, name), join(dir, MODULE));
            return;
        } catch { /* try the next candidate */ }
    }
}

function sweepStale(dir: string) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
        if (!name.includes(STALE_SUFFIX) && !name.endsWith(NEW_SUFFIX)) continue;
        try { rmSync(join(dir, name), { force: true }); } catch { /* still mapped by a running Discord; next start removes it */ }
    }
}

// Written through to disk before the rename, so a power cut can't leave a renamed but empty file.
function writeDurable(path: string, data: Buffer) {
    const fd = openSync(path, "w");
    try {
        for (let at = 0; at < data.length;) at += writeSync(fd, data, at, data.length - at);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

// Discord's original shader, kept outside Discord's folder. A Discord update that copies a patched file into a
// new folder leaves it without its backup; the original shader is put back from here then.
function shaderStorePath(fileSize: number, pos: number, size: number) {
    return join(app.getPath("userData"), "hdrstreamfix", `original-${fileSize}-${pos}-${size}.dxbc`);
}

function storeOriginal(fileSize: number, pos: number, blob: Buffer) {
    try {
        const path = shaderStorePath(fileSize, pos, blob.length);
        if (existsSync(path)) return;
        mkdirSync(dirname(path), { recursive: true });
        writeDurable(path + NEW_SUFFIX, blob);
        renameSync(path + NEW_SUFFIX, path);
    } catch { /* only a second safety net */ }
}

function loadOriginal(fileSize: number, pos: number, size: number): Buffer | null {
    try {
        const blob = readFileSync(shaderStorePath(fileSize, pos, size));
        const found = findShader(blob);
        return found && !found.patched && found.pos === 0 && found.blob.length === size ? blob : null;
    } catch {
        return null;
    }
}

// A loaded .node file can't be overwritten on Windows, but it can be renamed, so swap files by rename.
// If the second rename fails (antivirus still holding the new file), the old file goes straight back.
function swapIn(file: string, next: string, aside: string) {
    renameSync(file, aside);
    try {
        renameSync(next, file);
    } catch (e) {
        try { renameSync(aside, file); } catch { /* recoverMissing repairs this on the next start */ }
        throw e;
    }
}

function describeFile(found: ReturnType<typeof findShader>): FileResult {
    if (!found) return { state: "unknown", fingerprint: null };
    return found.patched ? { state: "patched", fingerprint: readFingerprint(found.blob) } : { state: "original", fingerprint: null };
}

function inspectFile(file: string): FileResult {
    try {
        return describeFile(findShader(readFileSync(file)));
    } catch (e) {
        return { state: "unknown", fingerprint: null, error: message(e) };
    }
}

function writeSwap(file: string, data: Buffer, aside: string) {
    const next = file + NEW_SUFFIX;
    try {
        writeDurable(next, data);
        swapIn(file, next, aside);
    } catch (e) {
        try { rmSync(next, { force: true }); } catch { /* swept on the next start */ }
        throw e;
    }
}

const validOriginal = (path: string) => {
    try {
        const found = findShader(readFileSync(path));
        return !!found && !found.patched;
    } catch {
        return false;
    }
};

// True when every part of the file is either the same as the backup or was never written (all zeros), which is what a
// crash or power loss during a swap leaves. The shader itself is skipped, since a patched one differs anyway.
// A file from another Discord version that this plugin can't read has other content and must be left alone.
function cutShort(buf: Buffer, backup: string) {
    try {
        const orig = readFileSync(backup);
        const found = findShader(orig);
        if (!found || found.patched || orig.length !== buf.length) return false;
        const end = found.pos + found.blob.length;
        for (let at = 0; at < buf.length; at += 4096) {
            const stop = Math.min(at + 4096, buf.length);
            if (at < end && stop > found.pos) continue;
            const part = buf.subarray(at, stop);
            if (!part.equals(orig.subarray(at, stop)) && part.some(b => b !== 0)) return false;
        }
        return true;
    } catch {
        return false;
    }
}

// Patches the file to `want`, or restores the original when `want` is null. Reads the module once.
function syncFile(file: string, want: number[] | null, repaired = false): FileResult {
    let res: FileResult = { state: "unknown", fingerprint: null };
    try {
        const buf = readFileSync(file);
        const found = findShader(buf);
        res = describeFile(found);
        const backup = file + BACKUP_SUFFIX;

        if (!found) {
            // Empty or only partly written: a swap cut short by a crash or power loss.
            if (!repaired && (buf.length === 0 ? validOriginal(backup) : cutShort(buf, backup))) {
                swapIn(file, backup, stalePath(file));
                return syncFile(file, want, true);
            }
            return want ? { ...res, error: NOT_FOUND, unrecognised: true } : res;
        }

        if (found.patched) {
            if (!existsSync(shaderStorePath(buf.length, found.pos, found.blob.length)) && existsSync(backup)) {
                try {
                    const orig = readFileSync(backup);
                    const clean = findShader(orig);
                    if (clean && !clean.patched && orig.length === buf.length && clean.pos === found.pos) storeOriginal(buf.length, clean.pos, clean.blob);
                } catch { /* backup unreadable */ }
            }
        } else {
            storeOriginal(buf.length, found.pos, found.blob);
        }

        if (!want) {
            if (!found.patched) return res;
            if (validOriginal(backup)) {
                swapIn(file, backup, stalePath(file));
                return { state: "original", fingerprint: null };
            }
            const orig = loadOriginal(buf.length, found.pos, found.blob.length);
            if (!orig) return { ...res, error: NO_BACKUP };
            const out = Buffer.from(buf);
            orig.copy(out, found.pos);
            writeSwap(file, out, stalePath(file));
            return { state: "original", fingerprint: null };
        }

        const replacement = buildReplacement(found.blob.length, want);
        if (found.blob.equals(replacement)) return res;
        const out = Buffer.from(buf);
        replacement.copy(out, found.pos);

        let aside = stalePath(file);
        if (!found.patched) {
            // A backup that differs from the file being replaced is from another Discord version, or is itself patched.
            if (existsSync(backup) && !readFileSync(backup).equals(buf)) renameSync(backup, stalePath(file, "-backup"));
            if (!existsSync(backup)) aside = backup;
        }
        writeSwap(file, out, aside);
        return { state: "patched", fingerprint: readFingerprint(replacement) };
    } catch (e) {
        return { ...res, error: message(e) };
    }
}

// ---------- Monitor detection ----------

// A 32-bit Discord on 64-bit Windows would get the 32-bit PowerShell from System32; Sysnative reaches the real one.
const POWERSHELL = join(process.env.SystemRoot || "C:\\Windows", process.arch === "ia32" && process.env.PROCESSOR_ARCHITEW6432 ? "Sysnative" : "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const PROBE_ARGS = ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", "Add-Type -TypeDefinition $env:HDRSF_PROBE; [HsfProbe]::Run()"];
const probeOptions = (timeout: number) => ({
    env: { ...process.env, HDRSF_PROBE: DISPLAY_PROBE },
    windowsHide: true,
    timeout,
    maxBuffer: 1 << 20,
    encoding: "utf8" as const
});

// Node's error text starts with the whole command line; keep only what a person can act on.
function probeMessage(e: any): string {
    if (e?.code === "ENOENT") return "Windows PowerShell was not found.";
    if (e?.killed || e?.code === "ETIMEDOUT" || e?.signal) return "Windows took too long to answer.";
    const said = String(e?.stderr ?? "").split(/\r?\n/).map(l => l.trim()).find(l => l && !/^(At line|\+|~)/.test(l));
    const text = said || (e?.status != null || e?.stderr != null ? "PowerShell could not run the check." : message(e));
    return text.length > 200 ? text.slice(0, 197) + "..." : text;
}

function parseProbe(out: string): Screen[] {
    const line = out.split(/\r?\n/).find(l => l.trimStart().startsWith("{"));
    if (!line) throw new Error("Windows gave no answer about your screens.");
    const data = JSON.parse(line);
    if (!Array.isArray(data?.monitors)) throw new Error("Windows gave an unexpected answer about your screens.");
    const screens = (data.monitors as any[]).map((m): Screen => ({
        name: typeof m.name === "string" ? m.name.slice(0, 64) : "",
        gpu: typeof m.gpu === "string" ? m.gpu.slice(0, 128) : "",
        hdr: typeof m.hdr === "boolean" ? m.hdr : null,
        hdrSupported: typeof m.hdrSupported === "boolean" ? m.hdrSupported : null,
        sdrWhite: num(m.sdrWhite),
        maxLum: num(m.maxLum),
        bits: Number.isInteger(m.bits) ? m.bits : 0,
        primary: m.x === 0 && m.y === 0
    }));
    if (!screens.length) throw new Error(data.error || "Windows listed no screens.");
    return screens;
}

function probeSync(): Screen[] {
    return parseProbe(execFileSync(POWERSHELL, PROBE_ARGS, probeOptions(10000)));
}

function probeAsync(): Promise<Screen[]> {
    return new Promise((resolve, reject) => {
        execFile(POWERSHELL, PROBE_ARGS, probeOptions(20000), (err, stdout) => {
            if (err) return reject(err);
            try { resolve(parseProbe(stdout)); } catch (e) { reject(e); }
        });
    });
}

function cleanScreens(list: unknown): Screen[] {
    if (!Array.isArray(list)) return [];
    return list.filter(s => s && typeof s === "object").map((s: any) => ({
        name: typeof s.name === "string" ? s.name : "",
        gpu: typeof s.gpu === "string" ? s.gpu : "",
        hdr: typeof s.hdr === "boolean" ? s.hdr : null,
        hdrSupported: typeof s.hdrSupported === "boolean" ? s.hdrSupported : null,
        sdrWhite: num(s.sdrWhite),
        maxLum: num(s.maxLum),
        bits: Number.isInteger(s.bits) ? s.bits : 0,
        primary: !!s.primary
    }));
}

function readSaved(): Detected | null {
    try {
        const own = NativeSettings.store.plugins?.HDRStreamFix;
        const screens = cleanScreens(own?.screens?.list);
        if (screens.length) return { screens, source: "saved", at: Number(own.screens.at) || 0 };
        // Older versions remembered a single monitor, sometimes in the renderer's settings.
        const d = own?.display ?? RendererSettings.store.plugins?.HDRStreamFix?.display;
        const sdrWhite = num(Number(d?.sdrWhite)), maxLum = num(Number(d?.maxLum));
        if (sdrWhite) return { screens: [{ name: "", gpu: "", hdr: true, hdrSupported: true, sdrWhite, maxLum, bits: 0, primary: true }], source: "saved", at: 0 };
    } catch { /* settings unreadable */ }
    return null;
}

function save(screens: Screen[], at: number) {
    try {
        const { probeFailedAt: _, ...own } = NativeSettings.plain.plugins?.HDRStreamFix ?? {};
        NativeSettings.store.plugins.HDRStreamFix = { ...own, screens: { at, list: screens } };
    } catch { /* not remembered; Windows is asked again next start */ }
}

// After a failed check, later starts ask Windows in the background instead of making Discord wait for it again.
const FAIL_MEMORY = 7 * 24 * 3600 * 1000;

function recentFailure() {
    try {
        const at = Number(NativeSettings.store.plugins?.HDRStreamFix?.probeFailedAt) || 0;
        return Date.now() - at < FAIL_MEMORY;
    } catch {
        return false;
    }
}

function saveFailure() {
    try {
        NativeSettings.store.plugins.HDRStreamFix = { ...NativeSettings.plain.plugins?.HDRStreamFix, probeFailedAt: Date.now() };
    } catch { /* retried next start */ }
}

const HDR_TAG = Buffer.from("HDR check - ");
const HDR_LINE = /is_hdr: (true|false)(?:, sdr_white: ([\d.]+) nits, max_lum: Ok\(([\d.]+)\) nits)?/;
const LOG_FILES = 4;
const LOG_BYTES = 6 * 1024 * 1024;

function readTail(path: string, max: number) {
    const fd = openSync(path, "r");
    try {
        const { size } = fstatSync(fd);
        const buf = Buffer.allocUnsafe(Math.min(size, max));
        let got = 0;
        while (got < buf.length) {
            const n = readSync(fd, buf, got, buf.length - got, size - buf.length + got);
            if (!n) break;
            got += n;
        }
        return buf.subarray(0, got);
    } finally {
        closeSync(fd);
    }
}

// Last resort when Windows can't be asked: Discord's native capture logs each HDR screen's SDR white and peak.
function logScreens(): Screen[] {
    const found: Screen[] = [];
    try {
        const dir = join(app.getPath("userData"), "logs");
        const logs = readdirSync(dir)
            .filter(f => f.includes("webrtc"))
            .map(f => {
                const path = join(dir, f);
                try { return { path, time: statSync(path).mtimeMs }; } catch { return { path, time: 0 }; }
            })
            .sort((a, b) => b.time - a.time)
            .slice(0, LOG_FILES);

        for (const log of logs) {
            let buf: Buffer;
            try { buf = readTail(log.path, LOG_BYTES); } catch { continue; }
            for (let at = buf.indexOf(HDR_TAG); at >= 0; at = buf.indexOf(HDR_TAG, at + HDR_TAG.length)) {
                const m = HDR_LINE.exec(buf.toString("latin1", at, Math.min(buf.length, at + 160)));
                if (!m || m[1] !== "true") continue;
                const sdrWhite = num(Number(m[2])), maxLum = num(Number(m[3]));
                if (!sdrWhite || found.some(s => s.sdrWhite === sdrWhite && s.maxLum === maxLum)) continue;
                found.push({ name: "", gpu: "", hdr: true, hdrSupported: true, sdrWhite, maxLum, bits: 0, primary: !found.length });
            }
            if (found.length) break;
        }
    } catch { /* logs unreadable */ }
    return found;
}

// ---------- What to bake ----------

// Older versions had "Automatic brightness"; with it off, 100% meant Discord's brightness and people raised the
// slider to make up for it. 100% now means exactly the screen, so such a raised value would be far too bright.
function migrateSettings() {
    try {
        const s = RendererSettings.store.plugins?.HDRStreamFix;
        if (!s || !("autoBrightness" in s)) return;
        if (s.autoBrightness === false) s.brightness = 100;
        delete s.autoBrightness;
    } catch { /* left for the next start */ }
}

function settingsNow() {
    const s = RendererSettings.store.plugins?.HDRStreamFix;
    const on = !!s?.enabled && s.mode !== "discord" && s.accurateShader !== false;
    const brightness = typeof s?.brightness === "number" && Number.isFinite(s.brightness) ? s.brightness : 100;
    // 1 means the highlight roll-off is off. NaN and non-numbers fail the comparisons.
    const knee = typeof s?.highlights === "number" && s.highlights >= 0.5 && s.highlights <= 0.99 ? s.highlights : 1;
    // The settings page sees the defaults for anything that was never changed, so they are filled in here too.
    const key = [s?.mode === "discord", s?.accurateShader ?? true, s?.brightness ?? 100, s?.highlights ?? 1].join("|");
    return { on, brightness, knee, key };
}

function makePlan(screens: Screen[], brightness: number, knee: number): Plan {
    const b = Math.min(4, Math.max(0.25, brightness / 100));
    const rollB = knee < 1 ? 1 / (1 - knee) : 0;
    const slotFor = (s: Screen) => {
        const gain = 80 / s.sdrWhite! * b;
        // Brightest value this screen can send, in units of SDR white after the gain.
        const peak = s.maxLum ? s.maxLum / s.sdrWhite! * b : 0;
        const roll = knee < 1 && peak > 1 ? rollB - (1 - knee) / (peak - knee) ** 2 : 0;
        return { gain: Math.fround(gain), roll: Math.fround(roll) };
    };

    const rank = (s: Screen) => (s.hdr === true ? 0 : 4) + (s.primary ? 0 : 2) + (s.hdrSupported === true ? 0 : 1);
    const order = screens.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i);
    const roles: ScreenRole[] = screens.map(s => s.hdr === false && s.hdrSupported === false ? "sdr" : "unknown");

    const candidates = order.filter(({ s }) => s.sdrWhite && (s.hdr === true || s.hdrSupported === true));
    if (!candidates.length) {
        const values = [-Infinity, 0, 1, b, 0, ...Array(EXTRA_SLOTS * 3).fill(0)];
        return { values, screens: screens.map((s, i) => ({ ...s, role: roles[i] })), fallback: true, rollOff: false };
    }

    const def = candidates[0];
    const defSlot = slotFor(def.s);
    roles[def.i] = "default";
    // The shader tells screens apart only by peak brightness (2% window). A screen gets its own slot only when no other
    // HDR-capable screen has a peak near its own, so a slot can never catch the wrong screen.
    const peaks = screens.map((s, i) => ({ i, p: s.hdr !== false ? s.maxLum : null })).filter(x => x.p) as { i: number; p: number; }[];
    const isolated = (i: number, p: number) => !peaks.some(x => x.i !== i && Math.max(x.p, p) / Math.min(x.p, p) < KEY_GAP);
    const extra: { key: number; gain: number; roll: number; }[] = [];
    for (const { s, i } of candidates.slice(1)) {
        const slot = slotFor(s);
        if (slot.gain === defSlot.gain && slot.roll === defSlot.roll) roles[i] = "same";
        else if (!s.maxLum || !isolated(i, s.maxLum)) roles[i] = "ambiguous";
        else if (extra.length >= EXTRA_SLOTS) roles[i] = "unused";
        else {
            roles[i] = "matched";
            extra.push({ key: s.maxLum / 80, ...slot });
        }
    }

    const anyRoll = defSlot.roll > 0 || extra.some(e => e.roll > 0);
    const values = [anyRoll ? -knee : -Infinity, anyRoll ? rollB : 0, 0, defSlot.gain, defSlot.roll];
    for (let i = 0; i < EXTRA_SLOTS; i++) {
        const e = extra[i];
        values.push(e ? e.key : 0, e ? e.gain : 0, e ? e.roll : 0);
    }
    return { values, screens: screens.map((s, i) => ({ ...s, role: roles[i] })), fallback: false, rollOff: anyRoll };
}

// ---------- State ----------

type Core = Pick<ShaderStatus, "state" | "files" | "fingerprint" | "error">;

let detected: Detected = { screens: [], source: "none", at: 0 };
let loaded: ShaderStatus["loadedAtStartup"] = { state: "unknown", fingerprint: null };
let cached: { key: string; core: Core; } | null = null;
let refreshing: Promise<void> | null = null;
let probed = false;
// What the last sync used, so a late answer from Windows is applied without picking up settings nobody applied yet.
let lastUsed: ReturnType<typeof settingsNow> | null = null;
let lateSync = false;
// Keys (path, size, time) of the voice file as this plugin left it. Any other key means Discord replaced it.
const ownKeys = new Set<string>();
let replaced = false;

function useProbe(screens: Screen[]) {
    const at = Date.now();
    detected = { screens, source: "windows", at };
    save(screens, at);
}

function fileKey(file: string) {
    const s = statSync(file);
    return `${file}|${s.size}|${s.mtimeMs}`;
}

const mainKey = (files: string[]) => files.length ? fileKey(files[files.length - 1]) : "none";

function noteForeign(files: string[]) {
    try {
        if (ownKeys.size && !ownKeys.has(mainKey(files))) replaced = true;
    } catch { /* checked again next time */ }
}

function noteOwn(files: string[]) {
    try { ownKeys.add(mainKey(files)); } catch { /* checked again next time */ }
}

function toCore(results: FileResult[]): Core {
    if (!results.length) return { state: "missing", fingerprint: null, files: 0 };
    const main = results[results.length - 1];
    const errors = results.filter(r => r.error && (r === main || !r.unrecognised)).map(r => r.error);
    return {
        state: main.state,
        fingerprint: main.fingerprint,
        files: results.length,
        ...(errors.length ? { error: [...new Set(errors)].join(" ") } : {})
    };
}

function finish(core: Core): ShaderStatus {
    const { brightness, knee } = settingsNow();
    const plan = makePlan(detected.screens, brightness, knee);
    const hdr = detected.screens.map(s => s.hdr);
    return {
        ...core,
        loadedAtStartup: { ...loaded },
        replaced,
        screens: plan.screens,
        source: detected.source,
        checkedAt: detected.at,
        fallback: plan.fallback,
        hdrOn: hdr.includes(true) ? true : hdr.length && hdr.every(h => h === false) ? false : null,
        rollOff: plan.rollOff,
        ...(detected.probeError ? { probeError: detected.probeError } : {})
    };
}

function failed(e: unknown): ShaderStatus {
    return finish({ state: "unknown", fingerprint: null, files: 0, error: message(e) });
}

function inspect(): ShaderStatus {
    try {
        const files = voiceFolders().map(f => f.file).filter(f => existsSync(f));
        noteForeign(files);
        if (!files.length) return finish(toCore([]));
        const main = files[files.length - 1];
        const key = fileKey(main);
        if (cached?.key !== key) cached = { key, core: toCore([inspectFile(main)]) };
        return finish({ ...cached.core, files: files.length });
    } catch (e) {
        return failed(e);
    }
}

function sync(forceOff = false, using = settingsNow()): ShaderStatus {
    try {
        const { brightness, knee, key } = using;
        const on = using.on && !forceOff;
        lastUsed = { ...using, on };
        const want = on ? makePlan(detected.screens, brightness, knee).values : null;
        const folders = voiceFolders();
        for (const { dir, file } of folders) {
            try { recoverMissing(dir); } catch { /* reported as missing below */ }
            // While the module is still missing, a set-aside copy may be the only way to get it back.
            if (existsSync(file)) sweepStale(dir);
        }
        const before = folders.map(f => f.file).filter(f => existsSync(f));
        noteForeign(before);
        const files = folders.map(f => f.file).filter(f => existsSync(f));
        const core = toCore(files.map(f => syncFile(f, want)));
        noteOwn(files);
        cached = null;
        try {
            if (files.length) cached = { key: fileKey(files[files.length - 1]), core };
        } catch { /* the status is read from the file next time */ }
        return { ...finish(core), settingsKey: key };
    } catch (e) {
        return failed(e);
    }
}

function refresh(): Promise<void> {
    probed = true;
    refreshing ??= probeAsync().then(
        screens => { useProbe(screens); delete detected.probeError; },
        e => { detected = { ...detected, probeError: probeMessage(e) }; saveFailure(); }
    ).finally(() => { refreshing = null; });
    return refreshing;
}

const withTimeout = (p: Promise<void>, ms: number) => Promise.race([p, new Promise<void>(r => setTimeout(r, ms))]);

// Runs once when Discord starts, before the voice module is loaded, so what is baked here is what this session uses.
try {
    migrateSettings();
    const saved = readSaved();
    let background = false;
    if (saved) {
        detected = saved;
        // Saved values make startup quick; Windows is asked again in the background to notice changed screens.
        background = true;
    } else {
        const fromLogs = (probeError?: string) => {
            const screens = logScreens();
            detected = { screens, source: screens.length ? "log" : "none", at: 0, ...(probeError ? { probeError } : {}) };
        };
        // Only make Discord wait for Windows when the fix is on and the last check didn't fail.
        if (settingsNow().on && !recentFailure()) {
            probed = true;
            try {
                useProbe(probeSync());
            } catch (e) {
                fromLogs(probeMessage(e));
                saveFailure();
            }
        } else {
            fromLogs();
            background = settingsNow().on;
        }
    }
    const startup = sync();
    loaded = { state: startup.state, fingerprint: startup.fingerprint };
    if (startup.error) console.error("[HDRStreamFix]", startup.error);
    if (background) refresh();
} catch (e) {
    console.error("[HDRStreamFix]", e);
}

export async function syncShader(_: unknown, forceOff = false): Promise<ShaderStatus> {
    if (forceOff !== true) {
        // Turned on after a start with the fix off: Windows hasn't been asked yet.
        if (!probed && (detected.source === "log" || detected.source === "none")) refresh();
        if (refreshing) {
            await withTimeout(refreshing, 15000);
            // Windows is still busy. Its answer is applied when it does come.
            if (refreshing && !lateSync) {
                lateSync = true;
                void refreshing.then(() => {
                    lateSync = false;
                    if (lastUsed?.on) sync(false, lastUsed);
                });
            }
        }
    }
    return sync(forceOff === true);
}

export function getShaderStatus(_: unknown): ShaderStatus {
    return inspect();
}

// Asks Windows about the screens again and re-applies, e.g. after changing the SDR content brightness slider.
export async function rescanScreens(_: unknown): Promise<ShaderStatus> {
    await refresh();
    return sync();
}
