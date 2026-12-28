// Sonar SDK for C#, 0.2.1 (this file and sonar.dll or libsonar.so; .NET Standard 2.0 and C# 7.3, no packages).
// https://sunflare.me/docs/sonar-sdk
//
// What this computer is playing, in any app that shows up in the system's own media controls (Spotify, a browser,
// VLC...): the song, its cover, where it is, and the player's buttons, as they change. Windows 10 and 11, and Linux.
//
//   var sonar = new Sunflare.Sonar.SonarClient();
//   sonar.MediaChanged += m => Console.WriteLine(m == null ? "nothing plays" : m.Title + " by " + m.Artist);
//   sonar.ArtChanged += a => { if (a.Picture != null) ShowCover(a.Picture); };
//   sonar.Start();
//   sonar.Press(SonarButton.Next);
//   ...
//   sonar.Dispose();   // when your program closes
//
// The Sunflare.Sonar package has this file and the library for both systems. On its own, put the library where your
// program finds it: beside the .exe, or in a Unity project's Assets/Plugins. It listens on a
// thread of its own. Events come on the thread that called Start() when it has a SynchronizationContext (a UI thread, a
// game engine's main thread), else on that thread of its own. Nothing goes over the network.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Sunflare.Sonar
{
    /// <summary>The buttons of a player.</summary>
    public enum SonarButton
    {
        PlayPause = 0,
        Next = 1,
        Previous = 2,
        /// <summary>On or off.</summary>
        Shuffle = 3,
        /// <summary>Round none, track, list.</summary>
        Repeat = 4,
    }

    public enum SonarRepeat
    {
        None = 0,
        Track = 1,
        List = 2,
    }

    /// <summary>What plays.</summary>
    public sealed class SonarMedia
    {
        /// <summary>False while it's paused.</summary>
        public bool Playing { get; internal set; }
        public string Title { get; internal set; }
        /// <summary>Empty when the player doesn't say.</summary>
        public string Artist { get; internal set; }
        /// <summary>Empty when the player doesn't say.</summary>
        public string Album { get; internal set; }
        /// <summary>The player's id, as Skip takes it, such as "Spotify.exe".</summary>
        public string App { get; internal set; }
        /// <summary>The player's name to show, such as "Spotify".</summary>
        public string AppName { get; internal set; }
        /// <summary>Where the song was when this came. SonarClient.Position has it now.</summary>
        public TimeSpan Position { get; internal set; }
        /// <summary>Zero when the player doesn't say, as for a live stream.</summary>
        public TimeSpan Duration { get; internal set; }
        /// <summary>How fast it plays: 1 as recorded, 1.5 for a video sped up.</summary>
        public double Rate { get; internal set; }
        public bool Shuffle { get; internal set; }
        public SonarRepeat Repeat { get; internal set; }

        internal uint Buttons;

        /// <summary>Whether the player has this button now.</summary>
        public bool Can(SonarButton button)
        {
            return (Buttons & (1u << (int)button)) != 0;
        }
    }

    /// <summary>A song's cover.</summary>
    public sealed class SonarArt
    {
        public string Title { get; internal set; }
        public string Artist { get; internal set; }
        /// <summary>Such as "image/jpeg". Empty when the song has none.</summary>
        public string Type { get; internal set; }
        /// <summary>The picture file as the player gave it. Null when the song has none.</summary>
        public byte[] Picture { get; internal set; }
    }

    /// <summary>Listens to this computer's media players.</summary>
    public sealed class SonarClient : IDisposable
    {
        public const string Version = "0.2.1";

        readonly object gate = new object();
        readonly SynchronizationContext given;
        SynchronizationContext context;
        IntPtr handle;
        // presses that wait for their player: the handle is let go of after the last one
        int busy;
        Thread thread;
        string skip = "";
        volatile SonarMedia media;

        public SonarClient()
        {
        }

        /// <param name="context">Where events come, in place of the thread that calls Start().</param>
        public SonarClient(SynchronizationContext context)
        {
            given = context;
        }

        /// <summary>Another song, play or pause, a seek, a button that came or went. Null: nothing plays any more.</summary>
        public event Action<SonarMedia> MediaChanged;

        /// <summary>The cover of the song that plays, a moment after the song.</summary>
        public event Action<SonarArt> ArtChanged;

        /// <summary>It ended by itself: the players can't be listened to.</summary>
        public event Action Ended;

        /// <summary>What plays, or null.</summary>
        public SonarMedia Media
        {
            get { return media; }
        }

        /// <summary>Where the song is right now: it moves on by itself between events. Null when nothing plays.</summary>
        public TimeSpan? Position
        {
            get
            {
                lock (gate)
                {
                    long at = handle == IntPtr.Zero ? -1 : sonar_position(handle);
                    return at < 0 ? (TimeSpan?)null : TimeSpan.FromMilliseconds(at);
                }
            }
        }

        /// <summary>Starts listening. Throws a DllNotFoundException when the library isn't found, and a
        /// PlatformNotSupportedException where Sonar can't read the players.</summary>
        public void Start()
        {
            lock (gate)
            {
                if (thread != null) return;
                context = given ?? SynchronizationContext.Current;
                handle = sonar_open(Utf8(skip));
                if (handle == IntPtr.Zero) throw new PlatformNotSupportedException("Sonar reads the players of Windows and Linux.");
                IntPtr h = handle;
                thread = new Thread(() => Listen(h)) { IsBackground = true, Name = "sonar" };
                thread.Start();
            }
        }

        /// <summary>Stops listening. Start() begins anew.</summary>
        public void Stop()
        {
            Thread was;
            IntPtr h;
            lock (gate)
            {
                was = thread;
                h = handle;
                if (was == null) return;
                thread = null;
                handle = IntPtr.Zero;
                media = null;
                sonar_stop(h);
            }
            // The thread lets go of the rest itself; it's waited for so that a game engine can unload this code after. Not
            // in one of its own events, and not for long: a player may still owe an answer to a press.
            if (was != Thread.CurrentThread) was.Join(1000);
        }

        public void Dispose()
        {
            Stop();
        }

        /// <summary>Presses a button of the player that's shown, off this thread. True once the player took it.</summary>
        public Task<bool> Press(SonarButton button)
        {
            return Task.Run(() =>
            {
                IntPtr h;
                lock (gate)
                {
                    h = handle;
                    if (h == IntPtr.Zero) return false;
                    busy++;
                }
                try
                {
                    return sonar_press(h, (int)button) != 0;
                }
                finally
                {
                    lock (gate)
                    {
                        busy--;
                        Monitor.PulseAll(gate);
                    }
                }
            });
        }

        /// <summary>The players to pass over from now on, by their App, in place of the ones before. Before Start() too.</summary>
        public void Skip(params string[] apps)
        {
            var lines = new List<string>();
            foreach (string app in apps ?? new string[0])
                if (!string.IsNullOrEmpty(app)) lines.Add(app.Replace('\r', ' ').Replace('\n', ' '));
            lock (gate)
            {
                skip = string.Join("\n", lines);
                if (handle != IntPtr.Zero) sonar_skip(handle, Utf8(skip));
            }
        }

        void Listen(IntPtr h)
        {
            bool ended = false;
            try
            {
                while (true)
                {
                    // (back here once a second: a thread that never leaves native code would hang Unity's reload of scripts
                    // in a project that forgot Dispose)
                    IntPtr p = sonar_next(h, 1000);
                    if (p == IntPtr.Zero) continue;
                    var e = (Event)Marshal.PtrToStructure(p, typeof(Event));
                    if (e.Kind == 4) break;
                    if (e.Kind == 1)
                    {
                        var now = new SonarMedia
                        {
                            Playing = e.Playing != 0,
                            Title = Text(e.Title),
                            Artist = Text(e.Artist),
                            Album = Text(e.Album),
                            App = Text(e.App),
                            AppName = Text(e.AppName),
                            Position = TimeSpan.FromMilliseconds(e.PositionMs),
                            Duration = TimeSpan.FromMilliseconds(e.DurationMs),
                            Rate = e.Rate,
                            Shuffle = e.Shuffle != 0,
                            Repeat = (SonarRepeat)e.Repeat,
                            Buttons = e.Buttons,
                        };
                        Tell(h, () => { media = now; Raise(MediaChanged, now); });
                    }
                    else if (e.Kind == 2)
                    {
                        Tell(h, () => { media = null; Raise(MediaChanged, null); });
                    }
                    else if (e.Kind == 3)
                    {
                        var art = new SonarArt { Title = Text(e.Title), Artist = Text(e.Artist), Type = Text(e.ArtType) };
                        long size = (long)e.ArtSize;
                        if (e.Art != IntPtr.Zero && size > 0)
                        {
                            art.Picture = new byte[size];
                            Marshal.Copy(e.Art, art.Picture, 0, (int)size);
                        }
                        Tell(h, () => Raise(ArtChanged, art));
                    }
                }
                lock (gate)
                {
                    // not by Stop(): the players can't be listened to
                    if (handle == h)
                    {
                        ended = true;
                        thread = null;
                        handle = IntPtr.Zero;
                        media = null;
                    }
                    while (busy > 0) Monitor.Wait(gate);
                }
            }
            finally
            {
                sonar_free(h);
            }
            if (ended) Post(() => { var on = Ended; if (on != null) on(); });
        }

        // An event of the listening `h` began; none once it was stopped.
        void Tell(IntPtr h, Action what)
        {
            Post(() =>
            {
                lock (gate)
                    if (handle != h) return;
                what();
            });
        }

        void Post(Action what)
        {
            var to = context;
            if (to != null) to.Post(_ => what(), null);
            else what();
        }

        static void Raise<T>(Action<T> to, T with)
        {
            if (to != null) to(with);
        }

        // (Marshal.PtrToStringUTF8 and LPUTF8Str are newer than .NET Standard 2.0)
        static string Text(IntPtr p)
        {
            if (p == IntPtr.Zero) return "";
            int n = 0;
            while (Marshal.ReadByte(p, n) != 0) n++;
            var bytes = new byte[n];
            Marshal.Copy(p, bytes, 0, n);
            return Encoding.UTF8.GetString(bytes);
        }

        static byte[] Utf8(string s)
        {
            return Encoding.UTF8.GetBytes(s + "\0");
        }

        // sonar.h's sonar_event
        [StructLayout(LayoutKind.Sequential)]
        struct Event
        {
            public int Kind;
            public int Playing;
            public IntPtr Title;
            public IntPtr Artist;
            public IntPtr Album;
            public IntPtr App;
            public IntPtr AppName;
            public long PositionMs;
            public long DurationMs;
            public double Rate;
            public int Shuffle;
            public int Repeat;
            public uint Buttons;
            public IntPtr ArtType;
            public IntPtr Art;
            public UIntPtr ArtSize;
        }

        // sonar.dll on Windows, libsonar.so on Linux
        const string Library = "sonar";

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern IntPtr sonar_open(byte[] skip);

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern IntPtr sonar_next(IntPtr s, int waitMs);

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern long sonar_position(IntPtr s);

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern int sonar_press(IntPtr s, int button);

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern void sonar_skip(IntPtr s, byte[] skip);

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern void sonar_stop(IntPtr s);

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        static extern void sonar_free(IntPtr s);
    }
}
