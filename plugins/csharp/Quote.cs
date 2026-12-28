using System;
using System.Text;
using Sunflare;

// A menu item that quotes a message in your reply. It shows off a permission: with "messages" allowed on its card in
// Settings > Plugins, a click on the menu item comes with that one message; without it, click.Message is null.
// Compile it with: heliosc --plugin Quote.cs
[SunflarePlugin("quote-csharp", Name = "Quote", Version = "1.0.0", Author = "Sunflare",
    Description = "Right-click a message to quote it in your reply.", Permissions = new[] { "messages" })]
public class Quote : Plugin
{
    public override void Load()
    {
        AddContextMenuItem("quote", "Quote message");
        OnClick("quote", click =>
        {
            if (click.Message == null)
            {
                Toast("Turn on \"Read a message\" for Quote in Settings > Plugins to use this.");
                return;
            }
            var quote = new StringBuilder(click.Message.AuthorDisplayName).Append(" said:\n");
            foreach (string line in click.Message.Text.Split('\n', StringSplitOptions.RemoveEmptyEntries))
                quote.Append("> ").Append(line).Append('\n');
            Composer.Insert(quote.ToString());
        });
    }
}
