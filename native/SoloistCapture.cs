// soloist-capture: records the audio that one Windows process plays (WASAPI process
// loopback) and writes it to stdout as raw PCM: signed 16-bit little-endian, 48 kHz, stereo.
// The bot runs it against the Spotify Soloist process and sends that audio to Discord.
//
// Built by setup.ps1 with the C# compiler that ships with Windows (.NET Framework 4.x),
// so it is written for C# 5. Needs Windows 10 version 2004 (build 19041) or newer.
//
//   soloist-capture.exe --pid <process id> [--rate 48000] [--channels 2]
//   soloist-capture.exe --list-devices     (audio outputs and their IDs, for SOLOIST_AUDIO_DEVICE)
//   soloist-capture.exe --self-test        (checks that this Windows supports process loopback)
//   soloist-capture.exe --version
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace SoloistCapture
{
    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    // Marker interface: tells COM the completion handler can be called from any thread.
    [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject
    {
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr format, IntPtr audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint bufferFrames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint paddingFrames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr deviceFormat);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint numFramesToRead, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint numFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint numFramesInNextPacket);
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorComObject
    {
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int Item(int index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
        [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore properties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PropertyKey
    {
        public Guid FormatId;
        public int PropertyId;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct PropVariant
    {
        [FieldOffset(0)] public short VarType;
        [FieldOffset(8)] public IntPtr Pointer;
        [FieldOffset(16)] public IntPtr Padding;
    }

    [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int GetAt(int index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
    }

    class CompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public int Result = unchecked((int)0x80004005);
        public object Activated;

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            try
            {
                int hr;
                object activated;
                operation.GetActivateResult(out hr, out activated);
                Result = hr;
                Activated = activated;
            }
            catch (Exception error)
            {
                Result = Marshal.GetHRForException(error);
            }
            finally
            {
                Done.Set();
            }
        }
    }

    static class Native
    {
        [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
        public static extern void ActivateAudioInterfaceAsync(
            [In, MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
            [In, MarshalAs(UnmanagedType.LPStruct)] Guid riid,
            [In] IntPtr activationParams,
            [In] IActivateAudioInterfaceCompletionHandler completionHandler,
            out IActivateAudioInterfaceAsyncOperation activationOperation);
    }

    static class Program
    {
        const string Version = "1.0.0";
        const string ProcessLoopbackPath = "VAD\\Process_Loopback";
        const short VT_BLOB = 65;
        const short VT_LPWSTR = 31;
        const int AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
        const int PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0;
        const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
        const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
        const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
        const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
        static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

        static void Log(string message)
        {
            try
            {
                Console.Error.WriteLine("[soloist-capture] " + message);
                Console.Error.Flush();
            }
            catch (Exception)
            {
            }
        }

        static string Hex(int hr)
        {
            return "0x" + hr.ToString("X8");
        }

        [MTAThread]
        static int Main(string[] args)
        {
            int pid = 0;
            int rate = 48000;
            int channels = 2;
            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i];
                string next = i + 1 < args.Length ? args[i + 1] : null;
                if (arg == "--version") { Console.WriteLine("soloist-capture " + Version); return 0; }
                if (arg == "--list-devices") return ListDevices();
                if (arg == "--self-test") return SelfTest();
                if (arg == "--pid" && next != null) { int.TryParse(next, out pid); i++; continue; }
                if (arg == "--rate" && next != null) { int.TryParse(next, out rate); i++; continue; }
                if (arg == "--channels" && next != null) { int.TryParse(next, out channels); i++; continue; }
            }
            if (pid <= 0)
            {
                Log("usage: soloist-capture.exe --pid <process id> | --list-devices | --self-test | --version");
                return 2;
            }
            if (rate < 8000 || rate > 192000) rate = 48000;
            if (channels < 1 || channels > 2) channels = 2;
            try
            {
                return Capture(pid, rate, channels);
            }
            catch (Exception error)
            {
                Log("capture failed: " + error.Message);
                return 1;
            }
        }

        static IAudioClient ActivateProcessLoopback(int pid, out int hr)
        {
            // AUDIOCLIENT_ACTIVATION_PARAMS { ActivationType; TargetProcessId; ProcessLoopbackMode }
            IntPtr activation = Marshal.AllocHGlobal(12);
            // PROPVARIANT holding a VT_BLOB that points at the activation params.
            IntPtr variant = Marshal.AllocHGlobal(IntPtr.Size == 8 ? 24 : 16);
            try
            {
                Marshal.WriteInt32(activation, 0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK);
                Marshal.WriteInt32(activation, 4, pid);
                Marshal.WriteInt32(activation, 8, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE);
                for (int offset = 0; offset < (IntPtr.Size == 8 ? 24 : 16); offset += 4) Marshal.WriteInt32(variant, offset, 0);
                Marshal.WriteInt16(variant, 0, VT_BLOB);
                Marshal.WriteInt32(variant, 8, 12);
                Marshal.WriteIntPtr(variant, IntPtr.Size == 8 ? 16 : 12, activation);

                CompletionHandler handler = new CompletionHandler();
                IActivateAudioInterfaceAsyncOperation operation;
                Native.ActivateAudioInterfaceAsync(ProcessLoopbackPath, IID_IAudioClient, variant, handler, out operation);
                if (!handler.Done.WaitOne(10000))
                {
                    hr = unchecked((int)0x800705B4); // timeout
                    return null;
                }
                hr = handler.Result;
                if (hr < 0) return null;
                return handler.Activated as IAudioClient;
            }
            finally
            {
                Marshal.FreeHGlobal(variant);
                Marshal.FreeHGlobal(activation);
            }
        }

        static int SelfTest()
        {
            try
            {
                int hr;
                IAudioClient client = ActivateProcessLoopback(Process.GetCurrentProcess().Id, out hr);
                if (client == null)
                {
                    Console.WriteLine("FAIL process loopback is not available (" + Hex(hr) + "). Windows 10 version 2004 or newer is required.");
                    return 1;
                }
                Marshal.ReleaseComObject(client);
                Console.WriteLine("OK process loopback capture is available");
                return 0;
            }
            catch (Exception error)
            {
                Console.WriteLine("FAIL " + error.Message);
                return 1;
            }
        }

        static IntPtr WaveFormat(int rate, int channels)
        {
            IntPtr format = Marshal.AllocHGlobal(18);
            short blockAlign = (short)(channels * 2);
            Marshal.WriteInt16(format, 0, 1); // WAVE_FORMAT_PCM
            Marshal.WriteInt16(format, 2, (short)channels);
            Marshal.WriteInt32(format, 4, rate);
            Marshal.WriteInt32(format, 8, rate * blockAlign);
            Marshal.WriteInt16(format, 12, blockAlign);
            Marshal.WriteInt16(format, 14, 16);
            Marshal.WriteInt16(format, 16, 0);
            return format;
        }

        static bool ProcessGone(int pid)
        {
            try
            {
                Process process = Process.GetProcessById(pid);
                return process.HasExited;
            }
            catch (ArgumentException)
            {
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        static int Capture(int pid, int rate, int channels)
        {
            if (ProcessGone(pid))
            {
                Log("process " + pid + " is not running");
                return 3;
            }
            int hr;
            IAudioClient client = ActivateProcessLoopback(pid, out hr);
            if (client == null)
            {
                Log("could not open process loopback for pid " + pid + " (" + Hex(hr) + "). Windows 10 version 2004 or newer is required.");
                return 4;
            }
            IntPtr format = WaveFormat(rate, channels);
            try
            {
                hr = client.Initialize(0, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, 2000000, 0, format, IntPtr.Zero);
                if (hr < 0) { Log("IAudioClient.Initialize failed " + Hex(hr)); return 5; }
            }
            finally
            {
                Marshal.FreeHGlobal(format);
            }
            AutoResetEvent ready = new AutoResetEvent(false);
            hr = client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
            if (hr < 0) { Log("SetEventHandle failed " + Hex(hr)); return 5; }
            Guid captureId = IID_IAudioCaptureClient;
            object service;
            hr = client.GetService(ref captureId, out service);
            if (hr < 0 || service == null) { Log("GetService(IAudioCaptureClient) failed " + Hex(hr)); return 5; }
            IAudioCaptureClient capture = (IAudioCaptureClient)service;
            hr = client.Start();
            if (hr < 0) { Log("IAudioClient.Start failed " + Hex(hr)); return 5; }
            Log("capturing pid " + pid + " at " + rate + " Hz, " + channels + " channel(s)");

            int frameBytes = channels * 2;
            Stream output = Console.OpenStandardOutput();
            byte[] buffer = new byte[rate * frameBytes];
            byte[] silence = new byte[rate * frameBytes / 10];
            Stopwatch clock = Stopwatch.StartNew();
            long framesWritten = 0;
            long lastProcessCheck = 0;
            long behindLimit = rate * 60 / 1000;  // fill gaps longer than 60 ms
            long slack = rate * 20 / 1000;        // but stay 20 ms behind the clock
            long aheadLimit = rate * 300 / 1000;  // forget debt beyond 300 ms

            try
            {
                while (true)
                {
                    ready.WaitOne(20);
                    long elapsedMs = clock.ElapsedMilliseconds;
                    if (elapsedMs - lastProcessCheck > 1000)
                    {
                        lastProcessCheck = elapsedMs;
                        if (ProcessGone(pid)) { Log("process " + pid + " exited"); return 0; }
                    }
                    bool gotAudio = false;
                    uint packetFrames;
                    hr = capture.GetNextPacketSize(out packetFrames);
                    if (hr < 0) { Log("GetNextPacketSize failed " + Hex(hr)); return 6; }
                    while (packetFrames > 0)
                    {
                        IntPtr data;
                        uint frames;
                        uint flags;
                        ulong devicePosition;
                        ulong qpcPosition;
                        hr = capture.GetBuffer(out data, out frames, out flags, out devicePosition, out qpcPosition);
                        if (hr < 0) { Log("GetBuffer failed " + Hex(hr)); return 6; }
                        int bytes = (int)frames * frameBytes;
                        if (bytes > buffer.Length) buffer = new byte[bytes];
                        if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data == IntPtr.Zero) Array.Clear(buffer, 0, bytes);
                        else Marshal.Copy(data, buffer, 0, bytes);
                        capture.ReleaseBuffer(frames);
                        if (bytes > 0)
                        {
                            output.Write(buffer, 0, bytes);
                            framesWritten += frames;
                            gotAudio = true;
                        }
                        hr = capture.GetNextPacketSize(out packetFrames);
                        if (hr < 0) { Log("GetNextPacketSize failed " + Hex(hr)); return 6; }
                    }
                    long expected = clock.ElapsedTicks * rate / Stopwatch.Frequency;
                    if (!gotAudio && expected - framesWritten > behindLimit)
                    {
                        // Nothing is playing: keep a steady real-time stream of silence so
                        // Discord's sender never has to catch up in a burst.
                        long missing = Math.Min(expected - framesWritten - slack, rate);
                        while (missing > 0)
                        {
                            int frames = (int)Math.Min(missing, silence.Length / frameBytes);
                            output.Write(silence, 0, frames * frameBytes);
                            framesWritten += frames;
                            missing -= frames;
                        }
                    }
                    if (framesWritten - expected > aheadLimit) framesWritten = expected + aheadLimit;
                    output.Flush();
                }
            }
            catch (IOException)
            {
                // The bot closed the pipe.
                return 0;
            }
            finally
            {
                client.Stop();
            }
        }

        static int ListDevices()
        {
            try
            {
                IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                string defaultId = null;
                IMMDevice defaultDevice;
                if (enumerator.GetDefaultAudioEndpoint(0, 1, out defaultDevice) >= 0 && defaultDevice != null)
                {
                    defaultDevice.GetId(out defaultId);
                }
                IMMDeviceCollection devices;
                int hr = enumerator.EnumAudioEndpoints(0, 1, out devices);
                if (hr < 0) { Console.WriteLine("Could not list audio outputs (" + Hex(hr) + ")"); return 1; }
                int count;
                devices.GetCount(out count);
                Console.WriteLine("Audio outputs (put an ID in SOLOIST_AUDIO_DEVICE in .env to send Spotify there):");
                for (int i = 0; i < count; i++)
                {
                    IMMDevice device;
                    if (devices.Item(i, out device) < 0 || device == null) continue;
                    string id;
                    device.GetId(out id);
                    string name = FriendlyName(device);
                    string mark = id == defaultId ? "  (default)" : "";
                    Console.WriteLine("");
                    Console.WriteLine("  " + name + mark);
                    Console.WriteLine("  ID: " + id);
                }
                return 0;
            }
            catch (Exception error)
            {
                Console.WriteLine("Could not list audio outputs: " + error.Message);
                return 1;
            }
        }

        static string FriendlyName(IMMDevice device)
        {
            try
            {
                IPropertyStore store;
                if (device.OpenPropertyStore(0, out store) < 0 || store == null) return "(unnamed)";
                PropertyKey key = new PropertyKey();
                key.FormatId = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0");
                key.PropertyId = 14;
                PropVariant value;
                if (store.GetValue(ref key, out value) < 0) return "(unnamed)";
                if (value.VarType == VT_LPWSTR && value.Pointer != IntPtr.Zero) return Marshal.PtrToStringUni(value.Pointer);
                return "(unnamed)";
            }
            catch (Exception)
            {
                return "(unnamed)";
            }
        }
    }
}
