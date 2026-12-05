/*
 * cordmuffin
 * Copyright (c) 2026 cordmuffin contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Compiled ps_4_0 replacement for Discord's HDR tone-map shader (source: faithful4.hlsl in the HDRStreamFix test kit).
// native.ts swaps 14 placeholder floats in it; PLACEHOLDERS there lists them in order.
export const FAITHFUL_SHADER =
    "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";

// Read-only Windows display probe, compiled by PowerShell's Add-Type in a short-lived child process.
// QueryDisplayConfig + DisplayConfigGetDeviceInfo give each monitor's name, HDR state and SDR-white
// level (the Windows "SDR content brightness" slider); DXGI IDXGIOutput6::GetDesc1 gives its peak,
// colour space, bit depth and the graphics card it is on. Prints one line of JSON.
export const DISPLAY_PROBE = String.raw`
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

public static class HsfProbe
{
    [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
    [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint paths, IntPtr pathArray, ref uint modes, IntPtr modeArray, IntPtr topology);
    [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(IntPtr packet);
    [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int Enum(IntPtr self, uint index, out IntPtr item);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int Desc(IntPtr self, IntPtr desc);

    static readonly Guid FactoryId = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    static readonly Guid Output6Id = new Guid("068346e8-aaec-4b84-add7-137f513f77a1");

    static T Slot<T>(IntPtr obj, int slot) where T : class
    {
        IntPtr vtbl = Marshal.ReadIntPtr(obj);
        return Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size), typeof(T)) as T;
    }

    static string Str(IntPtr p, int offset, int chars)
    {
        string s = Marshal.PtrToStringUni(IntPtr.Add(p, offset), chars);
        int z = s.IndexOf('\0');
        return z >= 0 ? s.Substring(0, z) : s;
    }

    static string Esc(string s)
    {
        var b = new StringBuilder("\"");
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < 0x20 || c > 0x7e) b.AppendFormat("\\u{0:x4}", (int)c);
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    static string Num(double v) { return double.IsNaN(v) || double.IsInfinity(v) ? "null" : v.ToString("0.###", CultureInfo.InvariantCulture); }

    class Mon
    {
        public string Gdi = "", Name = "", Gpu = "";
        public int X, Y, W, H, Bits, ColorSpace = -1;
        public double SdrWhite, MaxLum, MaxFull, MinLum;
        public int Hdr = -1, HdrSupported = -1;
    }

    static int Info(IntPtr buf, int type, int size, long adapter, uint id)
    {
        for (int i = 0; i < size; i++) Marshal.WriteByte(buf, i, 0);
        Marshal.WriteInt32(buf, 0, type);
        Marshal.WriteInt32(buf, 4, size);
        Marshal.WriteInt64(buf, 8, adapter);
        Marshal.WriteInt32(buf, 16, (int)id);
        return DisplayConfigGetDeviceInfo(buf);
    }

    static void ReadDisplayConfig(Dictionary<string, Mon> byGdi)
    {
        uint np, nm;
        if (GetDisplayConfigBufferSizes(2, out np, out nm) != 0) return;
        IntPtr paths = Marshal.AllocHGlobal((int)np * 72), modes = Marshal.AllocHGlobal((int)nm * 64), buf = Marshal.AllocHGlobal(512);
        try
        {
            if (QueryDisplayConfig(2, ref np, paths, ref nm, modes, IntPtr.Zero) != 0) return;
            for (int i = 0; i < np; i++)
            {
                IntPtr p = IntPtr.Add(paths, i * 72);
                long srcAdapter = Marshal.ReadInt64(p, 0); uint srcId = (uint)Marshal.ReadInt32(p, 8);
                long tgtAdapter = Marshal.ReadInt64(p, 20); uint tgtId = (uint)Marshal.ReadInt32(p, 28);
                if (Info(buf, 1, 84, srcAdapter, srcId) != 0) continue;
                string gdi = Str(buf, 20, 32);
                Mon m;
                if (!byGdi.TryGetValue(gdi, out m)) { m = new Mon(); m.Gdi = gdi; byGdi[gdi] = m; }
                if (Info(buf, 2, 420, tgtAdapter, tgtId) == 0) m.Name = Str(buf, 36, 64);
                if (Info(buf, 11, 24, tgtAdapter, tgtId) == 0)
                {
                    uint w = (uint)Marshal.ReadInt32(buf, 20);
                    if (w > 0) m.SdrWhite = w * 80.0 / 1000.0;
                }
                // Windows 11 24H2+ says outright whether the screen is in HDR, SDR or wide-colour (Auto Color Management) mode.
                if (Info(buf, 15, 36, tgtAdapter, tgtId) == 0)
                {
                    int v = Marshal.ReadInt32(buf, 20);
                    m.HdrSupported = (v & 16) != 0 ? 1 : 0;
                    m.Hdr = Marshal.ReadInt32(buf, 32) == 2 ? 1 : 0;
                }
                else if (Info(buf, 9, 32, tgtAdapter, tgtId) == 0)
                {
                    // Advanced colour on its own also covers SDR screens with Auto Color Management (wide colour enforced).
                    int v = Marshal.ReadInt32(buf, 20);
                    m.HdrSupported = (v & 1) != 0 ? 1 : 0;
                    m.Hdr = (v & 2) != 0 && (v & 4) == 0 && (v & 8) == 0 ? 1 : 0;
                }
            }
        }
        finally { Marshal.FreeHGlobal(paths); Marshal.FreeHGlobal(modes); Marshal.FreeHGlobal(buf); }
    }

    static void ReadDxgi(Dictionary<string, Mon> byGdi)
    {
        Guid fid = FactoryId;
        IntPtr factory;
        if (CreateDXGIFactory1(ref fid, out factory) != 0 || factory == IntPtr.Zero) return;
        IntPtr desc = Marshal.AllocHGlobal(1024);
        try
        {
            var enumAdapters = Slot<Enum>(factory, 12);
            for (uint a = 0; ; a++)
            {
                IntPtr adapter;
                if (enumAdapters(factory, a, out adapter) != 0) break;
                try
                {
                    string gpu = "";
                    if (Slot<Desc>(adapter, 10)(adapter, desc) == 0) gpu = Str(desc, 0, 128);
                    var enumOutputs = Slot<Enum>(adapter, 7);
                    for (uint o = 0; ; o++)
                    {
                        IntPtr output;
                        if (enumOutputs(adapter, o, out output) != 0) break;
                        try
                        {
                            IntPtr o6;
                            Guid oid = Output6Id;
                            if (Marshal.QueryInterface(output, ref oid, out o6) != 0) continue;
                            try
                            {
                                if (Slot<Desc>(o6, 27)(o6, desc) != 0) continue;
                                string gdi = Str(desc, 0, 32);
                                Mon m;
                                if (!byGdi.TryGetValue(gdi, out m)) { m = new Mon(); m.Gdi = gdi; byGdi[gdi] = m; }
                                m.Gpu = gpu;
                                int l = Marshal.ReadInt32(desc, 64), t = Marshal.ReadInt32(desc, 68), r = Marshal.ReadInt32(desc, 72), b = Marshal.ReadInt32(desc, 76);
                                m.X = l; m.Y = t; m.W = r - l; m.H = b - t;
                                // Fields after the HMONITOR at 88 move with the pointer size.
                                int d = IntPtr.Size - 8;
                                m.Bits = Marshal.ReadInt32(desc, 96 + d);
                                m.ColorSpace = Marshal.ReadInt32(desc, 100 + d);
                                float[] f = new float[3];
                                Marshal.Copy(IntPtr.Add(desc, 136 + d), f, 0, 3);
                                m.MinLum = f[0]; m.MaxLum = f[1]; m.MaxFull = f[2];
                            }
                            finally { Marshal.Release(o6); }
                        }
                        finally { Marshal.Release(output); }
                    }
                }
                finally { Marshal.Release(adapter); }
            }
        }
        finally { Marshal.FreeHGlobal(desc); Marshal.Release(factory); }
    }

    public static string Run()
    {
        var byGdi = new Dictionary<string, Mon>();
        string err = "";
        try { ReadDisplayConfig(byGdi); } catch (Exception e) { err += "displayconfig: " + e.Message + " "; }
        try { ReadDxgi(byGdi); } catch (Exception e) { err += "dxgi: " + e.Message; }
        var sb = new StringBuilder("{\"v\":1,\"error\":" + Esc(err.Trim()) + ",\"monitors\":[");
        bool first = true;
        foreach (Mon m in byGdi.Values)
        {
            if (!first) sb.Append(',');
            first = false;
            sb.Append("{\"gdi\":").Append(Esc(m.Gdi)).Append(",\"name\":").Append(Esc(m.Name)).Append(",\"gpu\":").Append(Esc(m.Gpu))
              .Append(",\"x\":").Append(m.X).Append(",\"y\":").Append(m.Y).Append(",\"w\":").Append(m.W).Append(",\"h\":").Append(m.H)
              .Append(",\"hdr\":").Append(m.ColorSpace >= 0 ? (m.ColorSpace == 12 ? "true" : "false") : (m.Hdr < 0 ? "null" : (m.Hdr == 1 ? "true" : "false")))
              .Append(",\"hdrSupported\":").Append(m.HdrSupported < 0 ? "null" : (m.HdrSupported == 1 ? "true" : "false"))
              .Append(",\"sdrWhite\":").Append(m.SdrWhite > 0 ? Num(m.SdrWhite) : "null")
              .Append(",\"maxLum\":").Append(m.MaxLum > 0 ? Num(m.MaxLum) : "null")
              .Append(",\"maxFullFrame\":").Append(m.MaxFull > 0 ? Num(m.MaxFull) : "null")
              .Append(",\"minLum\":").Append(Num(m.MinLum))
              .Append(",\"dcHdr\":").Append(m.Hdr).Append(",\"bits\":").Append(m.Bits).Append(",\"colorSpace\":").Append(m.ColorSpace).Append('}');
        }
        return sb.Append("]}").ToString();
    }
}
`;
