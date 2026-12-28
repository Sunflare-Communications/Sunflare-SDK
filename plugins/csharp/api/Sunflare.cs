using System;
using System.Collections.Generic;
using Helios;

// The Sunflare plugin API for C# compiled by heliosc (heliosc --plugin): the same surface a Lua plugin's sunflare
// table has, as C# classes. heliosc compiles this file with the plugin, so it runs in the plugin's sandbox like the
// plugin's own code; every call here is a call on the sunflare table (Lua/prelude.lua in HeliosSharp.Plugins).
//
// Calls that wait on the app (storage, settings, the composer, panels, toasts, Sleep) read like plain calls and give
// the app's answer: each piece of plugin code (Load, a handler, a timer) runs in a coroutine of its own, and a call that
// waits steps it aside until the answer is in, holding nothing else up. A request the app refuses is an error that
// stops that piece of code, which Plugin.Try catches.
namespace Sunflare
{
	/// <summary>
	/// Names the plugin: its manifest, read by heliosc when it compiles the plugin. Only the id is required; the rest
	/// default to "Untitled Plugin", "0.0.0" and "Unknown". Permissions: "messages", "composer".
	/// </summary>
	[AttributeUsage(AttributeTargets.Class)]
	public sealed class SunflarePluginAttribute : Attribute
	{
		public SunflarePluginAttribute(string id) { Id = id; }
		public string Id { get; private set; }
		public string Name { get; set; }
		public string Version { get; set; }
		public string Author { get; set; }
		public string Description { get; set; }
		public string[] Permissions { get; set; }
	}

	/// <summary>
	/// A Sunflare plugin in C#: derive from it, name it with [SunflarePlugin], and set it up in Load. It needs a public
	/// constructor without parameters. The static members can be called from anywhere in the plugin.
	/// </summary>
	public abstract class Plugin
	{
		/// <summary>Sets the plugin up: its buttons, menu items, settings and handlers. Runs once, when it starts.</summary>
		public abstract void Load();

		/// <summary>Runs a plugin. heliosc calls it, once, when the plugin starts; a plugin doesn't.</summary>
		public static void Start(Plugin plugin) { plugin.Load(); }

		internal static object Api { get { return Lua.Global("sunflare"); } }
		internal static object Fn(string name) { return Lua.Get(Api, name); }

		/// <summary>2: the version of Sunflare's plugin API this follows.</summary>
		public static int ApiVersion { get { return (int)(double)Lua.Get(Api, "apiVersion"); } }

		/// <summary>The plugin's manifest (id, name, version, author, description, permissions).</summary>
		public static Data Manifest { get { return Data.Wrap(Lua.Get(Api, "manifest")) as Data; } }

		/// <summary>
		/// A button in the message composer's icon row, up to three. icon: star, bolt, bell, sound, heart, smile,
		/// music, dice, clock, code, sparkle, globe, note, image, gift, list, search or calc.
		/// </summary>
		public static void AddComposerButton(string id, string icon, string title)
		{
			object t = Lua.NewTable();
			Lua.Set(t, "id", id);
			Lua.Set(t, "icon", icon);
			Lua.Set(t, "title", title);
			Lua.Call(Fn("addComposerButton"), t);
		}

		/// <summary>An item in the message right-click menu, up to three.</summary>
		public static void AddContextMenuItem(string id, string label)
		{
			object t = Lua.NewTable();
			Lua.Set(t, "id", id);
			Lua.Set(t, "label", label);
			Lua.Call(Fn("addContextMenuItem"), t);
		}

		/// <summary>Runs when the composer button or menu item with that id is clicked. A newer handler replaces an older one.</summary>
		public static void OnClick(string id, Action<ClickEvent> handler)
		{
			Lua.Call(Fn("onClick"), id, new Action<object>(raw => handler(new ClickEvent(new Data(raw)))));
		}

		/// <summary>A desktop notification (the title up to 100 characters, the body 300).</summary>
		public static void Notify(string title, string body)
		{
			object t = Lua.NewTable();
			Lua.Set(t, "title", title);
			Lua.Set(t, "body", body);
			Lua.Call(Fn("notify"), t);
		}

		/// <summary>Plays a short sound: a base64 data:audio/mpeg, data:audio/wav or data:audio/ogg URI.</summary>
		public static void PlaySound(string dataUri) { Lua.Call(Fn("playSound"), dataUri); }

		/// <summary>An in-app toast under the plugin's name, up to 300 characters. Toasts and notifications share 10 a minute.</summary>
		public static void Toast(string text) { Lua.Call(Fn("toast"), text); }

		/// <summary>Waits, without holding up the plugin's other work.</summary>
		public static void Sleep(int milliseconds) { Lua.Call(Fn("sleep"), milliseconds); }

		/// <summary>Runs the action once, after a while; gives the timer's id for ClearTimer.</summary>
		public static int SetTimeout(Action action, int milliseconds) { return (int)(double)Lua.Call(Lua.Global("setTimeout"), action, milliseconds); }

		/// <summary>Runs the action again and again, that far apart; gives the timer's id for ClearTimer.</summary>
		public static int SetInterval(Action action, int milliseconds) { return (int)(double)Lua.Call(Lua.Global("setInterval"), action, milliseconds); }

		/// <summary>Stops a timer from SetTimeout or SetInterval.</summary>
		public static void ClearTimer(int id) { Lua.Call(Lua.Global("clearTimeout"), id); }

		/// <summary>A line in the app's log (not in the chat).</summary>
		public static void Log(string text) { Lua.Call(Lua.Global("print"), text); }

		/// <summary>Any request to the app by its op, for one a newer app understands; gives its answer.</summary>
		public static object Request(string op, Data args)
		{
			return Data.Wrap(Lua.Call(Fn("request"), op, args == null ? null : args.Raw));
		}

		/// <summary>
		/// Runs the action and gives null, or the error that stopped it (a request the app refused, an exception
		/// thrown). The sandbox's limits on time and memory still stop the whole run.
		/// </summary>
		public static string Try(Action action)
		{
			object r = Lua.CallAll(Lua.Global("pcall"), action);
			if ((bool)Lua.Get(r, 1)) return null;
			object error = Lua.Get(r, 2);
			return error == null ? "error" : Lua.Call(Lua.Global("tostring"), error) as string;
		}
	}

	/// <summary>The plugin's own key/value store on this computer, kept until the plugin is removed: 256 KB, keys up to 100 characters.</summary>
	public static class Storage
	{
		static object Fn(string name) { return Lua.Get(Lua.Get(Plugin.Api, "storage"), name); }

		/// <summary>The value kept under the key: a string, a number (a double), a bool, Data, or null.</summary>
		public static object Get(string key) { return Data.Wrap(Lua.Call(Fn("get"), key)); }

		public static string GetString(string key, string fallback = null) { return Data.StringOf(Lua.Call(Fn("get"), key), fallback); }
		public static double GetNumber(string key, double fallback = 0) { return Data.NumberOf(Lua.Call(Fn("get"), key), fallback); }
		public static int GetInt(string key, int fallback = 0) { return (int)Data.NumberOf(Lua.Call(Fn("get"), key), fallback); }
		public static bool GetBool(string key, bool fallback = false) { return Data.BoolOf(Lua.Call(Fn("get"), key), fallback); }
		public static Data GetData(string key) { return Data.Wrap(Lua.Call(Fn("get"), key)) as Data; }

		/// <summary>Keeps a string, number, bool, Data or array under the key; null removes it. Fails past 256 KB.</summary>
		public static void Set(string key, object value) { Lua.Call(Fn("set"), key, Data.Plain(value)); }

		public static void Remove(string key) { Lua.Call(Fn("remove"), key); }
		public static string[] Keys() { return Data.Strings(Lua.Call(Fn("keys"))); }
		public static void Clear() { Lua.Call(Fn("clear")); }
	}

	/// <summary>Settings the app draws on the plugin's card in Settings, keeps, and says when they change.</summary>
	public static class Settings
	{
		static object Fn(string name) { return Lua.Get(Lua.Get(Plugin.Api, "settings"), name); }

		/// <summary>The plugin's settings, up to 12, once (usually in Load).</summary>
		public static void Define(params SettingField[] fields)
		{
			Data list = Data.List();
			foreach (SettingField f in fields) list.Add(f.Raw);
			Lua.Call(Fn("define"), list.Raw);
		}

		/// <summary>Every setting's value now, by its key; each one checked against its field.</summary>
		public static Data Get() { return Data.Wrap(Lua.Call(Fn("get"))) as Data ?? Data.Object(); }

		/// <summary>Runs with every value when the person changes one.</summary>
		public static void OnChange(Action<Data> handler)
		{
			Lua.Call(Fn("onChange"), new Action<object>(raw => handler(new Data(raw))));
		}
	}

	/// <summary>One setting: a text box, a switch, a number or a dropdown.</summary>
	public sealed class SettingField
	{
		internal readonly Data Raw;

		private SettingField(string key, string type, string label, object fallback)
		{
			Raw = Data.Object();
			Raw["key"] = key;
			Raw["type"] = type;
			Raw["label"] = label;
			Raw["default"] = fallback;
		}

		public static SettingField Text(string key, string label, string fallback = "", int maxLength = 0)
		{
			var f = new SettingField(key, "text", label, fallback);
			if (maxLength > 0) f.Raw["maxLength"] = maxLength;
			return f;
		}

		public static SettingField Toggle(string key, string label, bool fallback = false)
		{
			return new SettingField(key, "toggle", label, fallback);
		}

		public static SettingField Number(string key, string label, double fallback = 0, double? min = null, double? max = null, double? step = null)
		{
			var f = new SettingField(key, "number", label, fallback);
			if (min.HasValue) f.Raw["min"] = min.Value;
			if (max.HasValue) f.Raw["max"] = max.Value;
			if (step.HasValue) f.Raw["step"] = step.Value;
			return f;
		}

		public static SettingField Select(string key, string label, string fallback, params Option[] options)
		{
			var f = new SettingField(key, "select", label, fallback);
			f.Raw["options"] = Option.ListOf(options);
			return f;
		}

		/// <summary>A line under the setting saying more.</summary>
		public SettingField Described(string description)
		{
			Raw["description"] = description;
			return this;
		}
	}

	/// <summary>A choice in a dropdown: the value kept, and the words shown.</summary>
	public sealed class Option
	{
		public string Value { get; private set; }
		public string Label { get; private set; }

		public Option(string value, string label)
		{
			Value = value;
			Label = label;
		}

		internal static Data ListOf(Option[] options)
		{
			Data list = Data.List();
			foreach (Option o in options)
			{
				Data d = Data.Object();
				d["value"] = o.Value;
				d["label"] = o.Label;
				list.Add(d);
			}
			return list;
		}
	}

	/// <summary>
	/// The message box. A plugin only ever puts text in it (up to 2,000 characters a call); sending is always the
	/// person's choice. Each of these needs a click on the plugin's own button, menu item or panel in the last 5 seconds.
	/// </summary>
	public static class Composer
	{
		static object Fn(string name) { return Lua.Get(Lua.Get(Plugin.Api, "composer"), name); }

		/// <summary>Puts text in at the cursor.</summary>
		public static void Insert(string text) { Lua.Call(Fn("insert"), text); }

		/// <summary>Replaces the whole draft (Ctrl+Z undoes it).</summary>
		public static void SetText(string text) { Lua.Call(Fn("setText"), text); }

		/// <summary>The draft. Needs the composer permission.</summary>
		public static string GetText() { return Data.StringOf(Lua.Call(Fn("getText")), ""); }
	}

	/// <summary>The plugin's floating panel, which the app draws from blocks. One is open at a time.</summary>
	public static class Ui
	{
		static object Fn(string name) { return Lua.Get(Lua.Get(Plugin.Api, "ui"), name); }

		/// <summary>Opens the panel, or replaces what's in it. Needs a click on the plugin in the last 5 seconds.</summary>
		public static void ShowPanel(Panel panel) { Lua.Call(Fn("showPanel"), panel.ToRaw()); }

		/// <summary>Changes the open panel, any time it's open.</summary>
		public static void UpdatePanel(Panel panel) { Lua.Call(Fn("updatePanel"), panel.ToRaw()); }

		public static void ClosePanel() { Lua.Call(Fn("closePanel")); }

		/// <summary>Clicks and changes in the panel, and its closing.</summary>
		public static void OnPanelEvent(Action<PanelEvent> handler)
		{
			Lua.Call(Fn("onPanelEvent"), new Action<object>(raw => handler(new PanelEvent(new Data(raw)))));
		}
	}

	/// <summary>A panel: its title and up to 60 blocks.</summary>
	public sealed class Panel
	{
		public string Title { get; set; }
		private readonly Data m_Blocks = Data.List();

		public Panel(string title, params PanelBlock[] blocks)
		{
			Title = title;
			foreach (PanelBlock b in blocks) m_Blocks.Add(b.Raw);
		}

		public Panel Add(PanelBlock block)
		{
			m_Blocks.Add(block.Raw);
			return this;
		}

		internal object ToRaw()
		{
			Data d = Data.Object();
			if (Title != null) d["title"] = Title;
			d["blocks"] = m_Blocks;
			return d.Raw;
		}
	}

	/// <summary>One block of a panel. Set adds anything else the app understands.</summary>
	public sealed class PanelBlock
	{
		internal readonly Data Raw;

		private PanelBlock(string type)
		{
			Raw = Data.Object();
			Raw["type"] = type;
		}

		public PanelBlock Set(string key, object value)
		{
			Raw[key] = value;
			return this;
		}

		private PanelBlock With(string key, string value)
		{
			if (value != null) Raw[key] = value;
			return this;
		}

		public static PanelBlock Heading(string text) { return new PanelBlock("heading").Set("text", text); }

		public static PanelBlock Text(string text, bool muted = false)
		{
			PanelBlock b = new PanelBlock("text").Set("text", text);
			return muted ? b.Set("muted", true) : b;
		}

		public static PanelBlock Code(string text) { return new PanelBlock("code").Set("text", text); }

		public static PanelBlock Divider() { return new PanelBlock("divider"); }

		/// <summary>style: "primary", "danger", or null for plain.</summary>
		public static PanelBlock Button(string id, string label, string style = null, bool disabled = false)
		{
			PanelBlock b = new PanelBlock("button").Set("id", id).Set("label", label).With("style", style);
			return disabled ? b.Set("disabled", true) : b;
		}

		/// <summary>Buttons and text side by side, up to 12.</summary>
		public static PanelBlock Row(params PanelBlock[] children)
		{
			Data list = Data.List();
			foreach (PanelBlock c in children) list.Add(c.Raw);
			return new PanelBlock("row").Set("children", list);
		}

		/// <summary>A one-line text box. reset: replace what the person is typing, when you mean to (after a submit).</summary>
		public static PanelBlock Input(string id, string label = null, string placeholder = null, string value = null, int maxLength = 0, bool reset = false)
		{
			PanelBlock b = new PanelBlock("input").Set("id", id).With("label", label).With("placeholder", placeholder).With("value", value);
			if (maxLength > 0) b.Set("maxLength", maxLength);
			return reset ? b.Set("reset", true) : b;
		}

		public static PanelBlock Textarea(string id, string label = null, string placeholder = null, string value = null, int rows = 0, bool reset = false)
		{
			PanelBlock b = new PanelBlock("textarea").Set("id", id).With("label", label).With("placeholder", placeholder).With("value", value);
			if (rows > 0) b.Set("rows", rows);
			return reset ? b.Set("reset", true) : b;
		}

		public static PanelBlock Toggle(string id, string label, bool value) { return new PanelBlock("toggle").Set("id", id).Set("label", label).Set("value", value); }

		public static PanelBlock Select(string id, string label, string value, params Option[] options)
		{
			return new PanelBlock("select").Set("id", id).With("label", label).Set("value", value).Set("options", Option.ListOf(options));
		}

		/// <summary>src: a base64 data:image/png, jpeg, gif or webp URI, about 200 KB at most. Nothing is fetched.</summary>
		public static PanelBlock Image(string src, string alt = null, int width = 0)
		{
			PanelBlock b = new PanelBlock("image").Set("src", src).With("alt", alt);
			return width > 0 ? b.Set("width", width) : b;
		}
	}

	/// <summary>What the person allowed: "messages" (the message a menu item was used on), "composer" (reading the draft).</summary>
	public static class Permissions
	{
		static object Fn(string name) { return Lua.Get(Lua.Get(Plugin.Api, "permissions"), name); }

		public static string[] List() { return Data.Strings(Lua.Call(Fn("list"))); }

		public static bool Has(string name) { return Data.BoolOf(Lua.Call(Fn("has"), name), false); }
	}

	/// <summary>A click on one of the plugin's composer buttons ("composer") or menu items ("menu").</summary>
	public sealed class ClickEvent
	{
		public string Kind { get; private set; }
		public string Id { get; private set; }

		/// <summary>The message a menu item was used on, when the plugin holds the messages permission; else null.</summary>
		public MessageInfo Message { get; private set; }

		/// <summary>Everything the app sent.</summary>
		public Data Raw { get; private set; }

		public ClickEvent(Data raw)
		{
			Raw = raw;
			Kind = raw.GetString("kind");
			Id = raw.GetString("id");
			Data m = raw.GetData("message");
			Message = m == null ? null : new MessageInfo(m);
		}
	}

	/// <summary>A message, as a menu item's click carries it.</summary>
	public sealed class MessageInfo
	{
		public string Id { get; private set; }
		public string Text { get; private set; }
		public string AuthorUsername { get; private set; }
		public string AuthorDisplayName { get; private set; }
		public string CreatedAt { get; private set; }
		public Data Raw { get; private set; }

		public MessageInfo(Data raw)
		{
			Raw = raw;
			Id = raw.GetString("id");
			Text = raw.GetString("text", "");
			CreatedAt = raw.GetString("createdAt");
			Data author = raw.GetData("author");
			if (author != null)
			{
				AuthorUsername = author.GetString("username");
				AuthorDisplayName = author.GetString("displayName");
			}
		}
	}

	/// <summary>Something done in the plugin's panel: Type is "click", "change", "submit" or "close".</summary>
	public sealed class PanelEvent
	{
		public string Type { get; private set; }

		/// <summary>The block's id (none for "close").</summary>
		public string Id { get; private set; }

		/// <summary>A text box's text, a toggle's bool, a select's value.</summary>
		public object Value { get; private set; }

		/// <summary>The value as text ("" when it isn't text).</summary>
		public string Text { get; private set; }

		/// <summary>A toggle's state.</summary>
		public bool Checked { get; private set; }

		public Data Raw { get; private set; }

		public PanelEvent(Data raw)
		{
			Raw = raw;
			Type = raw.GetString("type");
			Id = raw.GetString("id");
			Value = raw["value"];
			Text = raw.GetString("value", "");
			Checked = raw.GetBool("value");
		}
	}

	/// <summary>
	/// Plain data the app hands over or keeps: a Lua table, as an object (string keys) or a list (counted from 0 here).
	/// Values are strings, numbers (doubles), bools, Data, or null.
	/// </summary>
	public sealed class Data
	{
		/// <summary>The Lua table itself.</summary>
		public object Raw { get; private set; }

		public Data(object raw) { Raw = raw ?? Lua.NewTable(); }

		/// <summary>A new object; sent as {} even while it's empty.</summary>
		public static Data Object() { return new Data(Lua.Call(Plugin.Fn("object"), Lua.NewTable())); }

		/// <summary>A new list; sent as [] even while it's empty.</summary>
		public static Data List() { return new Data(Lua.Call(Plugin.Fn("array"), Lua.NewTable())); }

		public object this[string key]
		{
			get { return Wrap(Lua.Get(Raw, key)); }
			set { Lua.Set(Raw, key, Plain(value)); }
		}

		/// <summary>A list's item, counting from 0.</summary>
		public object this[int index]
		{
			get { return Wrap(Lua.Get(Raw, index + 1)); }
			set { Lua.Set(Raw, index + 1, Plain(value)); }
		}

		/// <summary>How many items a list has.</summary>
		public int Count { get { return Lua.Length(Raw); } }

		/// <summary>Adds an item to the end of a list.</summary>
		public Data Add(object value)
		{
			Lua.Set(Raw, Lua.Length(Raw) + 1, Plain(value));
			return this;
		}

		public bool Has(string key) { return Lua.Get(Raw, key) != null; }
		public string GetString(string key, string fallback = null) { return StringOf(Lua.Get(Raw, key), fallback); }
		public double GetNumber(string key, double fallback = 0) { return NumberOf(Lua.Get(Raw, key), fallback); }
		public int GetInt(string key, int fallback = 0) { return (int)NumberOf(Lua.Get(Raw, key), fallback); }
		public bool GetBool(string key, bool fallback = false) { return BoolOf(Lua.Get(Raw, key), fallback); }
		public Data GetData(string key) { return Wrap(Lua.Get(Raw, key)) as Data; }

		/// <summary>An object's keys (a list's are its numbers, from 1, as text).</summary>
		public string[] Keys()
		{
			var keys = new List<string>();
			object next = Lua.Global("next");
			object k = Lua.Call(next, Raw);
			while (k != null)
			{
				keys.Add(Lua.Call(Lua.Global("tostring"), k) as string);
				k = Lua.Call(next, Raw, k);
			}
			return keys.ToArray();
		}

		public override string ToString()
		{
			object json = Lua.Global("json");
			if (json == null) return "Data";
			return StringOf(Lua.Call(Lua.Get(json, "serialize"), Raw), "Data");
		}

		/// <summary>Lua's name for a value's type: "nil", "string", "number", "boolean", "table", "function" ...</summary>
		public static string TypeOf(object value) { return Lua.Call(Lua.Global("type"), value) as string; }

		internal static object Wrap(object value) { return TypeOf(value) == "table" ? new Data(value) : value; }

		/// <summary>A value as the Lua side keeps it: Data as its table, an array as a list.</summary>
		internal static object Plain(object value)
		{
			if (value is Data d) return d.Raw;
			if (value is Array a)
			{
				Data list = List();
				for (int i = 0; i < a.Length; i++) list.Add(a.GetValue(i));
				return list.Raw;
			}
			return value;
		}

		internal static string StringOf(object v, string fallback) { return TypeOf(v) == "string" ? v as string : fallback; }
		internal static double NumberOf(object v, double fallback) { return TypeOf(v) == "number" ? (double)v : fallback; }
		internal static bool BoolOf(object v, bool fallback) { return TypeOf(v) == "boolean" ? (bool)v : fallback; }

		internal static string[] Strings(object list)
		{
			if (TypeOf(list) != "table") return new string[0];
			int n = Lua.Length(list);
			var out_ = new string[n];
			for (int i = 0; i < n; i++) out_[i] = StringOf(Lua.Get(list, i + 1), "");
			return out_;
		}
	}
}
