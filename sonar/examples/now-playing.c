/* What plays on this computer, a line for each change, and its covers as files. Ctrl+C ends it.
 *   Windows (a "x64 Native Tools" prompt):  cl /utf-8 /I..\include now-playing.c ..\windows-x64\sonar.lib
 *                                           (then copy ..\windows-x64\sonar.dll beside now-playing.exe)
 *   Linux:  gcc -I../include now-playing.c -L../linux-x64 -lsonar -Wl,-rpath,'$ORIGIN/../linux-x64' -o now-playing
 */
#include <stdio.h>
#include <string.h>

#include "sonar.h"

int main(void) {
    sonar *s = sonar_open(NULL);
    const sonar_event *e;
    if (!s) {
        fprintf(stderr, "Sonar can't read this system's players\n");
        return 1;
    }
    while ((e = sonar_next(s, -1)) != NULL && e->kind != SONAR_END) {
        if (e->kind == SONAR_MEDIA) {
            long long at = sonar_position(s) / 1000, of = e->duration_ms / 1000;
            printf("%s %s by %s, %lld:%02lld of %lld:%02lld (%s)\n", e->playing ? "playing" : "paused ", e->title, e->artist,
                   at / 60, at % 60, of / 60, of % 60, e->app_name);
        } else if (e->kind == SONAR_NOTHING) {
            printf("nothing plays\n");
        } else if (e->kind == SONAR_ART && e->art_size > 0) {
            const char *name = strcmp(e->art_type, "image/png") == 0 ? "cover.png" : "cover.jpg";
            FILE *f = fopen(name, "wb");
            if (f) {
                fwrite(e->art, 1, e->art_size, f);
                fclose(f);
                printf("  its cover: %s, %lu bytes\n", name, (unsigned long)e->art_size);
            }
        }
        fflush(stdout);
    }
    sonar_free(s);
    return 0;
}
