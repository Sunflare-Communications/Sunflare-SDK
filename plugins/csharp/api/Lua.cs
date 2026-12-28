namespace Helios
{
	/// <summary>
	/// The script's own values, from compiled C#. heliosc turns each call into a few VM instructions (none of them is
	/// a real method), so they work only in code heliosc compiles; anywhere else they throw. They reach what the
	/// script's globals hold and nothing else: in a plugin that's Lua's safe libraries and the sunflare table, the same
	/// as a Lua plugin has. The Sunflare plugin API (Sunflare.cs) is built on them; a plugin rarely needs them itself.
	/// </summary>
	public static class Lua
	{
		/// <summary>A global: <c>_ENV[name]</c>.</summary>
		public static extern object Global(string name);

		/// <summary><c>table[key]</c>. A number key is a Lua index, counting from 1.</summary>
		public static extern object Get(object table, object key);

		/// <summary><c>table[key] = value</c>.</summary>
		public static extern void Set(object table, object key, object value);

		/// <summary>A new, empty Lua table.</summary>
		public static extern object NewTable();

		/// <summary>The length operator, <c>#value</c>: a list's count, a string's length.</summary>
		public static extern int Length(object value);

		/// <summary>Calls a Lua function and gives its first result (null when it gives none).</summary>
		public static extern object Call(object function, params object[] args);

		/// <summary>Calls a Lua function and gives every result, in a Lua list.</summary>
		public static extern object CallAll(object function, params object[] args);
	}
}
