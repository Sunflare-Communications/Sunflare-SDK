// What plays on this computer, a line for each change. Enter plays or pauses, q and Enter ends it.
// In a console project: this file and the Sunflare.Sonar package. Without the package: this file and csharp/Sonar.cs, with
// sonar.dll (Windows) or libsonar.so (Linux) copied to the folder your program is built into.
using System;
using Sunflare.Sonar;

static class NowPlaying
{
    static void Main()
    {
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        using (var sonar = new SonarClient())
        {
            sonar.MediaChanged += m =>
            {
                if (m == null) Console.WriteLine("nothing plays");
                else Console.WriteLine("{0} {1} by {2}, {3:m\\:ss} of {4:m\\:ss} ({5})", m.Playing ? "playing" : "paused ", m.Title, m.Artist, sonar.Position ?? m.Position, m.Duration, m.AppName);
            };
            sonar.ArtChanged += a => Console.WriteLine(a.Picture == null ? "  it has no cover" : "  its cover: " + a.Type + ", " + a.Picture.Length + " bytes");
            sonar.Ended += () => Console.WriteLine("Sonar ended");
            sonar.Start();
            string line;
            while ((line = Console.ReadLine()) != null && line != "q")
                if (!sonar.Press(SonarButton.PlayPause).Result) Console.WriteLine("  the player didn't take it");
        }
    }
}
