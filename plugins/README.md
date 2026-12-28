# Sunflare plugin SDK 0.1.0

Plugins add things to the Sunflare desktop app: buttons in the message box, items in a message's menu, a panel with your
own controls, settings, and storage of their own. A plugin is one file that someone installs from Settings > Plugins.

Write one in Lua or in C#. Both run on HeliosSharp, Sunflare's plugin runtime, with the same API and in the same sandbox:
no network, no files, no other programs. A plugin can't send messages or use anyone's account.

**Not in Sunflare yet:** Lua and C# plugins come in a later version of the desktop app, so you can write yours now. The
version out today runs plugins written in JavaScript.

| Folder | What's in it |
|---|---|
| `lua/` | Example plugins in Lua, ready to install |
| `csharp/` | Example plugins in C#, and `Plugins.csproj` with the API for your editor |
| `heliosc.cmd`, `heliosc.sh` | Start the C# compiler (in `compiler/`), in the download only |

## Lua

```lua
-- ==SunflarePlugin==
-- @id          my-plugin
-- @name        My Plugin
-- @version     1.0.0
-- @author      Your Name
-- @description A composer button that says hello, and counts.
-- ==/SunflarePlugin==

sunflare.addComposerButton({ id = 'hello', icon = 'smile', title = 'Say hello' })

sunflare.onClick('hello', function(ev)
  local count = (sunflare.storage.get('count') or 0) + 1
  sunflare.storage.set('count', count)
  sunflare.composer.insert('Hello from Lua! (' .. count .. ')')
end)
```

Install the `.lua` file as it is. A call that asks the app something waits for its answer right there: no callbacks.

## C#

```csharp
using Sunflare;

[SunflarePlugin("my-plugin", Name = "My Plugin", Version = "1.0.0", Author = "Your Name",
    Description = "A composer button that says hello, and counts.")]
public class MyPlugin : Plugin
{
    public override void Load()
    {
        AddComposerButton("hello", "smile", "Say hello");
        OnClick("hello", click =>
        {
            int count = Storage.GetInt("count") + 1;
            Storage.Set("count", count);
            Composer.Insert($"Hello from C#! ({count})");
        });
    }
}
```

`heliosc` compiles it into one `.hasm` file, the one people install:

```
.\heliosc --plugin MyPlugin.cs                    on Windows
./heliosc.sh --plugin MyPlugin.cs                 on Linux and macOS
.\heliosc --plugin Main.cs Panel.cs -o my.hasm    a plugin in several files
```

It needs [.NET 8 or newer](https://dotnet.microsoft.com/download). Most C# works, including LINQ, generics and your own
structs. `async`, `yield`, records and tuples don't yet, and neither does anything a plugin isn't allowed to use, such as
files or `HttpClient`: `heliosc` says which line.

For completion while you write, open `csharp/Plugins.csproj` in Visual Studio, Rider or VS Code, and put your plugin
beside the examples.

## The examples

| Plugin | Lua | C# | Shows |
|---|---|---|---|
| Hello | `hello.lua` | `Hello.cs` | A composer button, storage, the message box |
| Quote | `quote.lua` | `Quote.cs` | A menu item, and a permission |
| Snippets | `snippets.lua` | | Settings, storage and a panel |
| Notes | | `Notes.cs` | The same, and saving a message from its menu |

## Coming from a JavaScript plugin

The calls have the same names, so a JavaScript plugin moves to Lua almost line by line: `{ id: 'x' }` becomes
`{ id = 'x' }`, `ev => { ... }` becomes `function(ev) ... end`, and `await` goes away.

The full guide, with every call and limit: https://sunflare.me/docs/plugins

Free to use in your own projects, free or paid: see `LICENSE.txt`.
