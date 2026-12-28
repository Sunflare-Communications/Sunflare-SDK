using System;
using Sunflare;

// A notes panel: notes kept on this computer, a setting, a menu item that saves a message as a note, and a button
// that puts a note in the message box. Compile it with: heliosc --plugin Notes.cs
[SunflarePlugin("example.notes", Name = "Notes", Version = "1.0.0", Author = "Sunflare",
    Description = "Keep short notes and drop them into a message.", Permissions = new[] { "messages" })]
public class Notes : Plugin
{
    const int Most = 20;

    public override void Load()
    {
        Settings.Define(
            SettingField.Number("most", "Notes to keep", 10, 1, Most, 1),
            SettingField.Toggle("newestFirst", "Newest first", true));

        AddComposerButton("notes", "note", "Notes");
        AddContextMenuItem("save", "Save as a note");

        OnClick("notes", click => Ui.ShowPanel(Draw()));
        OnClick("save", click =>
        {
            if (click.Message == null)
            {
                Toast("Turn on \"Read a message\" for Notes in Settings > Plugins to save messages.");
                return;
            }
            Add(click.Message.AuthorDisplayName + ": " + click.Message.Text);
            Toast("Saved as a note.");
        });

        Ui.OnPanelEvent(e =>
        {
            if (e.Type == "submit" && e.Id == "new" && e.Text.Trim().Length > 0)
            {
                Add(e.Text.Trim());
                Ui.UpdatePanel(Draw(true));
            }
            else if (e.Type == "click" && e.Id.StartsWith("use:"))
            {
                Composer.Insert(Saved()[int.Parse(e.Id.Substring(4))]);
            }
            else if (e.Type == "click" && e.Id == "clear")
            {
                Storage.Remove("notes");
                Ui.UpdatePanel(Draw());
            }
        });
    }

    static string[] Saved()
    {
        Data list = Storage.GetData("notes");
        if (list == null) return new string[0];
        var notes = new string[list.Count];
        for (int i = 0; i < notes.Length; i++) notes[i] = list[i] as string;
        return notes;
    }

    static void Add(string note)
    {
        Data s = Settings.Get();
        int most = Math.Min(s.GetInt("most", 10), Most);
        string[] old = Saved();
        Data list = Data.List();
        list.Add(note.Length > 300 ? note.Substring(0, 300) + "..." : note);
        for (int i = 0; i < old.Length && list.Count < most; i++) list.Add(old[i]);
        Storage.Set("notes", list);
    }

    static Panel Draw(bool clearBox = false)
    {
        string[] notes = Saved();
        bool newestFirst = Settings.Get().GetBool("newestFirst", true);
        var panel = new Panel("Notes", PanelBlock.Input("new", placeholder: "Write a note, then Enter", maxLength: 300, reset: clearBox));
        if (notes.Length == 0) return panel.Add(PanelBlock.Text("No notes yet.", true));
        for (int n = 0; n < notes.Length; n++)
        {
            int i = newestFirst ? n : notes.Length - 1 - n;
            panel.Add(PanelBlock.Row(PanelBlock.Text(notes[i]), PanelBlock.Button("use:" + i, "Use")));
        }
        return panel.Add(PanelBlock.Divider()).Add(PanelBlock.Button("clear", "Clear All", "danger"));
    }
}
