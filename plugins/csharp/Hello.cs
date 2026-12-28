using Sunflare;

[SunflarePlugin("hello-csharp", Name = "Hello from C#", Version = "1.0.0", Author = "Sunflare",
    Description = "A composer button that says hello, and counts.")]
public class Hello : Plugin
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
