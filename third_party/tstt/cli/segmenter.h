/* Utterance segmentation for `tstt serve`: a C port of demo/segmenter.py (energy VAD with an adaptive noise floor),
 * line by line like web/segmenter.js, so the native server cuts at the same sample positions as the Python server
 * and the in-browser engine (tests/test_segmenter_parity.py checks it). Rules (20 ms frames):
 *   frame level = RMS in dBFS; noise floor = 10th percentile of the last ~8 s of levels (clamped to [-80, -35]);
 *   speech if level > max(floor + 10 dB, -55 dB); 120 ms of speech starts an utterance (300 ms pre-roll kept);
 *   700 ms of silence ends it (300 ms tail kept); a 20 s utterance is cut at its quietest frame of the last 2 s and
 *   the rest carries over. The float arithmetic follows numpy (pairwise sum, linear percentile). */
#ifndef TSTT_SEGMENTER_H
#define TSTT_SEGMENTER_H
#include <stddef.h>

#define SEG_SR 16000
#define SEG_FRAME 320

typedef struct {
    double silence_ms, max_seg_s, preroll_ms, tail_ms, min_speech_ms, margin_db, min_speech_db, floor_window_s,
        cut_search_s;
} seg_params;
void seg_default_params(seg_params *p);

typedef struct segmenter segmenter;
/* A finished segment. audio points into the segmenter (valid during the callback only). reason: "silence",
 * "max_len" or "flush". start/end: stream sample indices. */
typedef void (*seg_cb)(void *ud, const float *audio, long long n, long long start, long long end, const char *reason);

segmenter *seg_new(const seg_params *p);
void seg_free(segmenter *s);
/* Add samples (must be finite, in [-1, 1]; the server sanitizes). Calls cb for each finished segment. 0, or -1 if out
 * of memory. */
int seg_feed(segmenter *s, const float *x, long long n, seg_cb cb, void *ud);
/* End of stream: emits the segment in progress (reason "flush") if it contains speech; resets. Returns 1 if emitted. */
int seg_flush(segmenter *s, seg_cb cb, void *ud);

int seg_has_speech(const segmenter *s);
long seg_version(const segmenter *s);
/* Audio of the segment in progress (for a partial decode); valid until the next feed/flush. */
const float *seg_current(const segmenter *s, long long *n, long long *start);
long long seg_total_samples(const segmenter *s);
double seg_peak_db(const segmenter *s);
double seg_floor_db(const segmenter *s);

/* Whole recording at once (file uploads): 10 s chunks + flush, like segmenter.segment_offline. -1 if out of memory. */
int seg_offline(const seg_params *p, const float *x, long long n, seg_cb cb, void *ud);

#endif
