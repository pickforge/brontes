// The living Brontes cursor. Use each handle from one thread.
// Positions are logical pixels, times are seconds on any steady clock.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct BrontesCursor BrontesCursor;

typedef struct {
    float size;  // 1 is 24 logical pixels
    float trail; // 0 is off, 1 is the designed strength
    bool  shake;
    bool  marble; // marble core instead of obsidian
    bool  reduced_motion;
} BrontesCursorConfig;

enum { BRONTES_CURSOR_REST = 0, BRONTES_CURSOR_WAIT = 1, BRONTES_CURSOR_PAINT = 2 };

BrontesCursor* brontes_cursor_new(BrontesCursorConfig config);
void           brontes_cursor_free(BrontesCursor*);
void           brontes_cursor_configure(BrontesCursor*, BrontesCursorConfig config);
// The shape id of a theme image, or -1 for any other image.
int32_t        brontes_cursor_read_mark(const uint32_t* pixels, size_t len, size_t width);
// Writes the CSS name of a shape. False when it is unknown or too long.
bool           brontes_cursor_name(uint8_t id, char* out, size_t len);
void           brontes_cursor_shape(BrontesCursor*, uint8_t id, bool snap);
void           brontes_cursor_move(BrontesCursor*, double x, double y, double t);
// Moves without a trail.
void           brontes_cursor_warp(BrontesCursor*, double x, double y);
void           brontes_cursor_press(BrontesCursor*, bool main, double t);
void           brontes_cursor_release(BrontesCursor*);
// Starts from nothing and fades in.
void           brontes_cursor_appear(BrontesCursor*);
// REST: nothing until the next event. WAIT: call again next frame. PAINT: paint, then call again.
uint8_t        brontes_cursor_advance(BrontesCursor*, double t);
// Premultiplied ARGB, width * height values.
bool           brontes_cursor_paint(BrontesCursor*, uint32_t* out, size_t width, size_t height, float hot_x, float hot_y, float scale);

#ifdef __cplusplus
}
#endif
