/* Sonar SDK 0.2.0: what this computer is playing, for any project. https://sunflare.me/docs/sonar-sdk
 *
 * The song that plays in any app that shows up in the system's own media controls (Spotify, a browser, VLC...), its
 * cover, where it is, and the player's buttons, as they change. Windows 10 and 11, and Linux. It reads what the players
 * tell the system on this computer; nothing goes over the network.
 *
 *     sonar *s = sonar_open(NULL);
 *     const sonar_event *e;
 *     while ((e = sonar_next(s, -1)) && e->kind != SONAR_END)
 *         if (e->kind == SONAR_MEDIA)
 *             printf("%s by %s\n", e->title, e->artist);
 *     sonar_free(s);
 *
 * Link with sonar-static.lib (Windows, Visual C++) or libsonar.a (Linux), and Sonar is part of your program: nothing to
 * ship beside it. Or link with sonar.lib and ship sonar.dll, or with libsonar.so. Texts are UTF-8. In a game, call
 * sonar_next(s, 0) once a frame until it returns NULL, with no thread of your own.
 */
#ifndef SONAR_H
#define SONAR_H

#include <stddef.h>
#include <stdint.h>

#ifdef _MSC_VER
#pragma comment(lib, "ntdll.lib") /* a part of Windows that sonar-static.lib uses */
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct sonar sonar;

/* What an event is about (sonar_event.kind). */
enum {
    /* Something changed: another song, play or pause, a button that came or went, a seek. */
    SONAR_MEDIA = 1,
    /* Nothing plays any more. It's the first event when nothing plays at the start. */
    SONAR_NOTHING = 2,
    /* The cover of the song shown, a moment after the song. Again if the player swaps it. */
    SONAR_ART = 3,
    /* It's over: sonar_stop() was called, or the players can't be listened to. No other event follows. */
    SONAR_END = 4
};

/* sonar_event.repeat */
enum { SONAR_REPEAT_NONE = 0, SONAR_REPEAT_TRACK = 1, SONAR_REPEAT_LIST = 2 };

/* The buttons of sonar_press(). sonar_event.buttons has the bit (1u << button) set for each one the player has now. */
enum {
    SONAR_PLAY_PAUSE = 0,
    SONAR_NEXT = 1,
    SONAR_PREVIOUS = 2,
    SONAR_SHUFFLE = 3,   /* on or off */
    SONAR_REPEAT = 4     /* round none, track, list */
};

/* Texts are never NULL: empty where there's nothing to say. Later versions add fields at the end only. */
typedef struct sonar_event {
    int32_t kind;
    /* SONAR_MEDIA: 1 while it plays, 0 while it's paused. */
    int32_t playing;
    /* SONAR_MEDIA and SONAR_ART: the song. */
    const char *title;
    const char *artist;
    /* SONAR_MEDIA from here to buttons. The album is empty when the player doesn't say. */
    const char *album;
    /* The player: its id, as sonar_skip() takes it ("Spotify.exe"), and a name to show ("Spotify"). */
    const char *app;
    const char *app_name;
    /* Where the song was when the event was made (sonar_position() has it from then on), and how long it is: 0 when the
     * player doesn't say, as for a live stream, or hasn't yet (another SONAR_MEDIA follows). */
    int64_t position_ms;
    int64_t duration_ms;
    /* How fast it plays: 1 as recorded, 1.5 for a video sped up. */
    double rate;
    int32_t shuffle;
    int32_t repeat;
    uint32_t buttons;
    /* SONAR_ART: the picture as the player gave it, its type ("image/jpeg", "image/png") and bytes. NULL and 0 when the
     * song has none. */
    const char *art_type;
    const uint8_t *art;
    size_t art_size;
} sonar_event;

/* The SDK's version, "0.2.0". */
const char *sonar_version(void);

/* Starts listening. skip: the players to pass over, by their app, one on each line; NULL for none. NULL when this system
 * can't be read. End it with sonar_free(). */
sonar *sonar_open(const char *skip);

/* The next event, waiting for it at most wait_ms: 0 doesn't wait, -1 waits however long it takes. NULL when nothing came
 * in time. What it returns stays as it is until the next call; copy what you keep. Call it from one thread at a time. */
const sonar_event *sonar_next(sonar *s, int32_t wait_ms);

/* The rest can be called from any thread, also while another one waits in sonar_next(). */

/* Where the song shown is right now, in milliseconds: it moves on by itself between events. -1 when nothing plays. It goes
 * by the events sonar_next() has given, so keep calling that. */
int64_t sonar_position(sonar *s);

/* Presses a button of the player that's shown. 1 when the player took it. It waits for the player's answer, up to a few
 * seconds: not for a UI thread. What changed comes as an event. */
int32_t sonar_press(sonar *s, int32_t button);

/* The players to pass over from now on, one on each line, in place of the ones before. NULL for none. */
void sonar_skip(sonar *s, const char *skip);

/* Ends it: a sonar_next() that waits in another thread returns SONAR_END at once. */
void sonar_stop(sonar *s);

/* Lets go of it all. Nothing else may be using s: stop it, let your thread end, then free it. NULL is fine. */
void sonar_free(sonar *s);

#ifdef __cplusplus
}
#endif

#endif
