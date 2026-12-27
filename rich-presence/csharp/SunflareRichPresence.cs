// Sunflare Rich Presence SDK for C#, 0.1.0 (one file, .NET Standard 2.0 and C# 7.3).
// https://sunflare.me/docs/rich-presence-sdk
// Copyright (c) 2026 Sunflare. Free to use in your own projects, free or paid. The terms are in LICENSE.txt at
// https://github.com/Sunflare-Communications/Sunflare-SDK/tree/main/rich-presence
//
// Tells Sunflare on the same computer what's going on in your game: a line or two about it, how full the party
// is, how long is left, and a Join button for the player's friends. Sunflare shows it to their friends with the game
// it already shows them playing.
//
//   var presence = new Sunflare.RichPresence.RichPresenceClient("your application id");
//   presence.Join += secret => { /* a friend pressed Join: take this player to them */ };
//   presence.Start();
//   presence.SetActivity(new Activity { Details = "Ranked, on Mirage", State = "In a party", PartySize = 2, PartyMax = 5,
//                                       Start = DateTimeOffset.UtcNow });
//   ...
//   presence.Dispose();   // when the game closes
//
// It connects to Sunflare's own pipe on a thread of its own, keeps trying while Sunflare isn't running, and sends the
// latest activity again whenever it connects. Events come on the thread that called Start() when it has a
// SynchronizationContext (a UI thread, a game engine's main thread), else on that thread of its own. Nothing here goes over the
// network.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading;

namespace Sunflare.RichPresence
{
    /// <summary>What's going on in the game. Leave out what you don't have.</summary>
    public sealed class Activity
    {
        /// <summary>The first line, such as "Ranked, on Mirage". Up to 128 characters.</summary>
        public string Details { get; set; }

        /// <summary>The second line, such as "In a party". Up to 128 characters.</summary>
        public string State { get; set; }

        /// <summary>When this started: friends see how long it's been going.</summary>
        public DateTimeOffset? Start { get; set; }

        /// <summary>When this ends: friends see how long is left. Wins over Start.</summary>
        public DateTimeOffset? End { get; set; }

        /// <summary>How many are in the party, with PartyMax (both, or neither).</summary>
        public int PartySize { get; set; }

        /// <summary>How many the party can hold.</summary>
        public int PartyMax { get; set; }

        /// <summary>A picture of what's going on (the map, say), in place of the game's cover: an https:// link, up to 300 characters.</summary>
        public string Image { get; set; }

        /// <summary>A small picture on the corner of the other (the player's rank, say): an https:// link, up to 300 characters.</summary>
        public string Badge { get; set; }

        /// <summary>
        /// What your game needs to bring a friend to this player (a lobby id, say). Friends get a Join button; pressing it
        /// hands this to their own copy of your game, through the Join event. Up to 128 characters.
        /// </summary>
        public string JoinSecret { get; set; }
    }

    /// <summary>The game's side of Sunflare Rich Presence.</summary>
    public sealed class RichPresenceClient : IDisposable
    {
        public const string Version = "0.1.0";

        const int Handshake = 0, Frame = 1, Close = 2, Ping = 3, Pong = 4;
        const int FrameMax = 64 * 1024, TextMax = 128, PartyMax = 10000, PictureMax = 300;

        readonly string clientId;
        readonly string onlyPipe;
        readonly TimeSpan retry;
        readonly object gate = new object();
        readonly ManualResetEvent stopped = new ManualResetEvent(false);
        SynchronizationContext context;
        Thread thread;
        Stream pipe;
        string activityJson = "null";
        bool running, ready, joinWanted, subscribed;
        int nonce;
        Action<string> join;

        /// <summary>Sunflare is listening (again).</summary>
        public event Action Ready;

        /// <summary>Sunflare went away: it closed, or the player signed out. It's tried again on its own.</summary>
        public event Action Disconnected;

        /// <summary>Sunflare refused the client id. It isn't tried again.</summary>
        public event Action<string> Error;

        /// <summary>A friend pressed Join: the JoinSecret their game gave. Take this player to them.</summary>
        public event Action<string> Join
        {
            add
            {
                lock (gate)
                {
                    join += value;
                    joinWanted = true;
                    if (ready && !subscribed) Subscribe();
                }
            }
            remove { lock (gate) join -= value; }
        }

        /// <param name="clientId">Your application's id from Sunflare's Developer Portal.</param>
        /// <param name="retry">How long to wait before trying again while Sunflare isn't running (15 seconds).</param>
        /// <param name="pipeName">Where to connect, in place of Sunflare's own pipe (for tests).</param>
        public RichPresenceClient(string clientId, TimeSpan? retry = null, string pipeName = null)
        {
            if (!ValidId(clientId)) throw new ArgumentException("clientId is your application's id from Sunflare's Developer Portal", nameof(clientId));
            this.clientId = clientId;
            this.retry = retry ?? TimeSpan.FromSeconds(15);
            onlyPipe = pipeName;
        }

        /// <summary>Whether Sunflare is listening right now.</summary>
        public bool Connected { get { lock (gate) return ready; } }

        /// <summary>Connects, and keeps connecting while Sunflare isn't running, until Stop() or Dispose().</summary>
        public RichPresenceClient Start()
        {
            lock (gate)
            {
                if (running) return this;
                running = true;
                stopped.Reset();
                context = SynchronizationContext.Current;
                thread = new Thread(Run) { IsBackground = true, Name = "Sunflare Rich Presence" };
                thread.Start();
            }
            return this;
        }

        /// <summary>What's going on in the game. Kept, and sent again whenever Sunflare connects.</summary>
        /// <returns>true when Sunflare has it now, false when it isn't running (it gets it when it is).</returns>
        public bool SetActivity(Activity activity)
        {
            lock (gate)
            {
                activityJson = activity == null ? "null" : ActivityJson(activity);
                return ready && SendActivity();
            }
        }

        /// <summary>Nothing shown any more.</summary>
        public bool ClearActivity() { return SetActivity(null); }

        /// <summary>Lets go of Sunflare, and clears what it shows.</summary>
        public void Stop()
        {
            Thread t;
            lock (gate)
            {
                if (!running) return;
                running = false;
                if (ready) Write(Close, "{}");
                Drop();
                t = thread;
            }
            stopped.Set();
            if (t != null && t != Thread.CurrentThread) t.Join(2000);
        }

        public void Dispose() { Stop(); }

        void Run()
        {
            while (true)
            {
                lock (gate) if (!running) return;
                Stream s = Open();
                if (s != null) Talk(s);
                if (stopped.WaitOne(retry)) return;
            }
        }

        Stream Open()
        {
            foreach (string name in PipeNames())
            {
                NamedPipeClientStream s = null;
                try
                {
                    s = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
                    s.Connect(200);
                    return s;
                }
                catch (Exception)
                {
                    if (s != null) s.Dispose();
                }
            }
            return null;
        }

        IEnumerable<string> PipeNames()
        {
            if (onlyPipe != null) return new[] { onlyPipe };
            var names = new List<string>();
            bool windows = Path.DirectorySeparatorChar == '\\';
            string dir = windows ? null : (Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR") ?? Environment.GetEnvironmentVariable("TMPDIR") ?? "/tmp");
            for (int i = 0; i < 10; i++)
            {
                string name = "sunflare-ipc-" + i;
                // on Windows only the pipes that are there, so a missing one costs nothing
                if (windows && !PipeThere(name)) continue;
                names.Add(windows ? name : Path.Combine(dir, name));
            }
            return names;
        }

        static bool PipeThere(string name)
        {
            try { return Array.Exists(Directory.GetFiles(@"\\.\pipe\"), p => p.EndsWith(@"\" + name, StringComparison.OrdinalIgnoreCase)); }
            catch (Exception) { return true; }
        }

        void Talk(Stream s)
        {
            lock (gate)
            {
                if (!running) { s.Dispose(); return; }
                pipe = s;
                Write(Handshake, "{\"v\":1,\"client_id\":" + Json(clientId) + ",\"sdk\":" + Json("csharp/" + Version) + "}");
            }
            var head = new byte[8];
            try
            {
                while (true)
                {
                    if (!ReadAll(s, head, 8)) break;
                    int op = (int)ReadUInt(head, 0), len = (int)ReadUInt(head, 4);
                    if (len < 0 || len > FrameMax) break;
                    var body = new byte[len];
                    if (!ReadAll(s, body, len)) break;
                    if (!Heard(op, Encoding.UTF8.GetString(body))) break;
                }
            }
            catch (Exception) { }
            bool was;
            lock (gate)
            {
                was = ready;
                if (pipe == s) Drop();
            }
            if (was) Raise(Disconnected);
        }

        bool Heard(int op, string body)
        {
            if (op == Ping) { lock (gate) Write(Pong, body); return true; }
            var msg = MiniJson.Parse(body) as Dictionary<string, object>;
            if (op == Close)
            {
                if (msg != null && Num(msg, "code") == 4000)
                {
                    lock (gate) running = false;
                    stopped.Set();
                    string text = Str(msg, "message") ?? "Invalid Client ID";
                    Raise(Error, "Sunflare refused the client id: " + text);
                }
                return false;
            }
            if (op != Frame || msg == null) return true;
            if (Str(msg, "cmd") == "DISPATCH" && Str(msg, "evt") == "READY")
            {
                lock (gate)
                {
                    ready = true;
                    if (joinWanted) Subscribe();
                    if (activityJson != "null") SendActivity();
                }
                Raise(Ready);
            }
            else if (Str(msg, "cmd") == "DISPATCH" && Str(msg, "evt") == "ACTIVITY_JOIN")
            {
                var data = msg.TryGetValue("data", out object d) ? d as Dictionary<string, object> : null;
                string secret = data != null ? Str(data, "secret") : null;
                Action<string> j;
                lock (gate) j = join;
                if (secret != null) Raise(j, secret);
            }
            return true;
        }

        // ---- sending (under gate) ----

        bool SendActivity()
        {
            int pid;
            try { pid = System.Diagnostics.Process.GetCurrentProcess().Id; } catch (Exception) { pid = 0; }
            return Write(Frame, "{\"cmd\":\"SET_ACTIVITY\",\"nonce\":" + Json((++nonce).ToString(CultureInfo.InvariantCulture)) + ",\"args\":{\"pid\":" + pid.ToString(CultureInfo.InvariantCulture) + ",\"activity\":" + activityJson + "}}");
        }

        void Subscribe()
        {
            subscribed = Write(Frame, "{\"cmd\":\"SUBSCRIBE\",\"evt\":\"ACTIVITY_JOIN\",\"nonce\":" + Json((++nonce).ToString(CultureInfo.InvariantCulture)) + "}");
        }

        bool Write(int op, string json)
        {
            if (pipe == null) return false;
            byte[] body = Encoding.UTF8.GetBytes(json);
            var frame = new byte[8 + body.Length];
            WriteUInt(frame, 0, (uint)op);
            WriteUInt(frame, 4, (uint)body.Length);
            Buffer.BlockCopy(body, 0, frame, 8, body.Length);
            try
            {
                pipe.Write(frame, 0, frame.Length);
                pipe.Flush();
                return true;
            }
            catch (Exception) { return false; }
        }

        void Drop()
        {
            ready = false;
            subscribed = false;
            if (pipe != null)
            {
                try { pipe.Dispose(); } catch (Exception) { }
                pipe = null;
            }
        }

        void Raise(Action a)
        {
            if (a == null) return;
            if (context != null) context.Post(_ => a(), null);
            else a();
        }

        void Raise(Action<string> a, string v)
        {
            if (a == null) return;
            if (context != null) context.Post(_ => a(v), null);
            else a(v);
        }

        // ---- the activity as Sunflare reads it ----

        static string ActivityJson(Activity a)
        {
            var parts = new List<string>();
            string details = Line(a.Details), state = Line(a.State);
            if (details != null) parts.Add("\"details\":" + Json(details));
            if (state != null) parts.Add("\"state\":" + Json(state));
            var times = new List<string>();
            if (a.Start.HasValue) times.Add("\"start\":" + a.Start.Value.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture));
            if (a.End.HasValue) times.Add("\"end\":" + a.End.Value.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture));
            if (times.Count > 0) parts.Add("\"timestamps\":{" + string.Join(",", times.ToArray()) + "}");
            if (a.PartySize > 0 && a.PartyMax >= a.PartySize && a.PartyMax <= PartyMax)
                parts.Add("\"party\":{\"size\":[" + a.PartySize.ToString(CultureInfo.InvariantCulture) + "," + a.PartyMax.ToString(CultureInfo.InvariantCulture) + "]}");
            var pictures = new List<string>();
            if (IsPicture(a.Image)) pictures.Add("\"large_image\":" + Json(a.Image));
            if (IsPicture(a.Badge)) pictures.Add("\"small_image\":" + Json(a.Badge));
            if (pictures.Count > 0) parts.Add("\"assets\":{" + string.Join(",", pictures.ToArray()) + "}");
            if (!string.IsNullOrEmpty(a.JoinSecret) && a.JoinSecret.Length <= TextMax) parts.Add("\"secrets\":{\"join\":" + Json(a.JoinSecret) + "}");
            return "{" + string.Join(",", parts.ToArray()) + "}";
        }

        static bool IsPicture(string s)
        {
            if (s == null || s.Length <= 8 || s.Length > PictureMax || !s.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return false;
            foreach (char c in s) if (char.IsWhiteSpace(c)) return false;
            return true;
        }

        static string Line(string s)
        {
            if (s == null) return null;
            s = s.Trim();
            if (s.Length == 0) return null;
            return s.Length > TextMax ? s.Substring(0, TextMax) : s;
        }

        static bool ValidId(string id)
        {
            if (string.IsNullOrEmpty(id)) return false;
            bool digits = id.Length >= 5 && id.Length <= 24, hex = id.Length == 24;
            foreach (char c in id)
            {
                if (c < '0' || c > '9') digits = false;
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) hex = false;
            }
            return digits || hex;
        }

        static string Json(string s)
        {
            var b = new StringBuilder(s.Length + 2).Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': b.Append("\\\""); break;
                    case '\\': b.Append("\\\\"); break;
                    case '\n': b.Append("\\n"); break;
                    case '\r': b.Append("\\r"); break;
                    case '\t': b.Append("\\t"); break;
                    default:
                        if (c < 0x20 || c == '\u2028' || c == '\u2029') b.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else b.Append(c);
                        break;
                }
            }
            return b.Append('"').ToString();
        }

        static string Str(Dictionary<string, object> o, string k) { return o.TryGetValue(k, out object v) ? v as string : null; }
        static double Num(Dictionary<string, object> o, string k) { return o.TryGetValue(k, out object v) && v is double d ? d : double.NaN; }

        static bool ReadAll(Stream s, byte[] buf, int len)
        {
            int got = 0;
            while (got < len)
            {
                int n = s.Read(buf, got, len - got);
                if (n <= 0) return false;
                got += n;
            }
            return true;
        }

        static uint ReadUInt(byte[] b, int at) { return (uint)(b[at] | b[at + 1] << 8 | b[at + 2] << 16 | b[at + 3] << 24); }

        static void WriteUInt(byte[] b, int at, uint v)
        {
            b[at] = (byte)v;
            b[at + 1] = (byte)(v >> 8);
            b[at + 2] = (byte)(v >> 16);
            b[at + 3] = (byte)(v >> 24);
        }

        /// <summary>Just enough JSON to read what Sunflare says: objects, lists, text, numbers, true, false, null.</summary>
        static class MiniJson
        {
            public static object Parse(string s)
            {
                int i = 0;
                try { return Value(s, ref i); } catch (Exception) { return null; }
            }

            static void Space(string s, ref int i) { while (i < s.Length && char.IsWhiteSpace(s[i])) i++; }

            static object Value(string s, ref int i)
            {
                Space(s, ref i);
                char c = s[i];
                if (c == '{')
                {
                    var o = new Dictionary<string, object>();
                    i++;
                    Space(s, ref i);
                    if (s[i] == '}') { i++; return o; }
                    while (true)
                    {
                        Space(s, ref i);
                        string k = Text(s, ref i);
                        Space(s, ref i);
                        i++; // :
                        o[k] = Value(s, ref i);
                        Space(s, ref i);
                        if (s[i++] == '}') return o;
                    }
                }
                if (c == '[')
                {
                    var l = new List<object>();
                    i++;
                    Space(s, ref i);
                    if (s[i] == ']') { i++; return l; }
                    while (true)
                    {
                        l.Add(Value(s, ref i));
                        Space(s, ref i);
                        if (s[i++] == ']') return l;
                    }
                }
                if (c == '"') return Text(s, ref i);
                if (s.Substring(i).StartsWith("true", StringComparison.Ordinal)) { i += 4; return true; }
                if (s.Substring(i).StartsWith("false", StringComparison.Ordinal)) { i += 5; return false; }
                if (s.Substring(i).StartsWith("null", StringComparison.Ordinal)) { i += 4; return null; }
                int start = i;
                while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
                return double.Parse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture);
            }

            static string Text(string s, ref int i)
            {
                var b = new StringBuilder();
                i++; // "
                while (s[i] != '"')
                {
                    char c = s[i++];
                    if (c != '\\') { b.Append(c); continue; }
                    char e = s[i++];
                    switch (e)
                    {
                        case 'n': b.Append('\n'); break;
                        case 'r': b.Append('\r'); break;
                        case 't': b.Append('\t'); break;
                        case 'b': b.Append('\b'); break;
                        case 'f': b.Append('\f'); break;
                        case 'u': b.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture)); i += 4; break;
                        default: b.Append(e); break;
                    }
                }
                i++;
                return b.ToString();
            }
        }
    }
}
