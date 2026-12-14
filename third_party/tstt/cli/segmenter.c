/* C port of demo/segmenter.py (see segmenter.h). Names follow the Python code. */
#include "segmenter.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

/* numpy does not contract a*b+c into FMA; neither may we (clang does by default within an expression) */
#if defined(__clang__)
#pragma STDC FP_CONTRACT OFF
#endif

struct segmenter {
    int silence_frames, max_frames, preroll_frames, tail_frames, min_speech_frames, cut_search_frames;
    double margin_db, min_speech_db;
    double *hist; /* ring buffer of the last hist_max levels (np.percentile does not depend on the order) */
    int hist_max, hist_n, hist_head;
    double *sorted;
    double floor;
    long long n_frames_seen;
    float pending[SEG_FRAME];
    int n_pending;
    long long total_samples;
    double peak_db;
    /* current segment: frames stored back to back */
    float *frames;
    double *levels;
    unsigned char *speech;
    int n_frames, cap;
    long long seg_start;
    int speech_count, sil_run, triggered;
    long version;
};

void seg_default_params(seg_params *p) {
    p->silence_ms = 700; p->max_seg_s = 20.0; p->preroll_ms = 300; p->tail_ms = 300; p->min_speech_ms = 120;
    p->margin_db = 10.0; p->min_speech_db = -55.0; p->floor_window_s = 8.0; p->cut_search_s = 2.0;
}

/* Python round(): half to even (nearbyint in the default rounding mode) */
static int pyround(double x) { return (int)nearbyint(x); }
static int imax(int a, int b) { return a > b ? a : b; }

static void reset_segment(segmenter *s, long long start) {
    s->n_frames = 0;
    s->seg_start = start;
    s->speech_count = 0;
    s->sil_run = 0;
    s->triggered = 0;
    s->version = 0;
}

segmenter *seg_new(const seg_params *p) {
    segmenter *s = (segmenter *)calloc(1, sizeof *s);
    if (!s) return NULL;
    double f = SEG_FRAME * 1000.0 / SEG_SR; /* ms per frame */
    s->silence_frames = imax(1, pyround(p->silence_ms / f));
    s->max_frames = imax(10, pyround(p->max_seg_s * 1000 / f));
    s->preroll_frames = imax(1, pyround(p->preroll_ms / f));
    s->tail_frames = imax(0, pyround(p->tail_ms / f));
    s->min_speech_frames = imax(1, pyround(p->min_speech_ms / f));
    s->cut_search_frames = imax(1, pyround(p->cut_search_s * 1000 / f));
    s->margin_db = p->margin_db;
    s->min_speech_db = p->min_speech_db;
    s->hist_max = imax(10, pyround(p->floor_window_s * 1000 / f));
    s->hist = (double *)malloc(sizeof(double) * (size_t)s->hist_max);
    s->sorted = (double *)malloc(sizeof(double) * (size_t)s->hist_max);
    s->floor = -70.0;
    s->peak_db = -100.0;
    if (!s->hist || !s->sorted) { seg_free(s); return NULL; }
    reset_segment(s, 0);
    return s;
}

void seg_free(segmenter *s) {
    if (!s) return;
    free(s->hist); free(s->sorted); free(s->frames); free(s->levels); free(s->speech);
    free(s);
}

int seg_has_speech(const segmenter *s) { return s->triggered; }
long seg_version(const segmenter *s) { return s->version; }
long long seg_total_samples(const segmenter *s) { return s->total_samples; }
double seg_peak_db(const segmenter *s) { return s->peak_db; }
double seg_floor_db(const segmenter *s) { return s->floor; }
const float *seg_current(const segmenter *s, long long *n, long long *start) {
    *n = (long long)s->n_frames * SEG_FRAME;
    *start = s->seg_start;
    return s->frames;
}

/* numpy's pairwise sum (numpy/_core/src/umath/loops_utils.h.src: PW_BLOCKSIZE 128, 8 accumulators) */
static double pairwise_sum(const double *a, int n) {
    if (n < 8) {
        double res = 0.;
        for (int i = 0; i < n; i++) res += a[i];
        return res;
    }
    if (n <= 128) {
        double r[8];
        for (int k = 0; k < 8; k++) r[k] = a[k];
        int i;
        for (i = 8; i < n - (n % 8); i += 8)
            for (int k = 0; k < 8; k++) r[k] += a[i + k];
        double res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
        for (; i < n; i++) res += a[i];
        return res;
    }
    int n2 = n / 2;
    n2 -= n2 % 8;
    return pairwise_sum(a, n2) + pairwise_sum(a + n2, n - n2);
}

static int cmp_double(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return x < y ? -1 : x > y;
}

/* np.percentile(x, q), default "linear" method (same expressions as numpy, so the same rounding) */
static double percentile(double *v, int n, double q) {
    qsort(v, (size_t)n, sizeof(double), cmp_double);
    double qq = q / 100;
    double virt = n * qq + (1 + qq * (1 - 1 - 1)) - 1;
    int below = (int)floor(virt);
    if (below < 0) below = 0;
    if (below > n - 1) below = n - 1;
    int above = below + 1 > n - 1 ? n - 1 : below + 1;
    double g = virt - floor(virt);
    double a = v[below], b = v[above], diff = b - a;
    return g >= 0.5 ? b - diff * (1 - g) : a + diff * g;
}

static void update_floor(segmenter *s, double level) {
    if (s->hist_n < s->hist_max) s->hist[(s->hist_head + s->hist_n++) % s->hist_max] = level;
    else { s->hist[s->hist_head] = level; s->hist_head = (s->hist_head + 1) % s->hist_max; }
    s->n_frames_seen++;
    if (s->n_frames_seen % 10 == 1) { /* every 200 ms is plenty */
        memcpy(s->sorted, s->hist, sizeof(double) * (size_t)s->hist_n);
        double p = percentile(s->sorted, s->hist_n, 10);
        s->floor = fmin(fmax(p, -80.0), -35.0);
    }
}

static int reserve(segmenter *s, int frames) {
    if (frames <= s->cap) return 0;
    int cap = s->cap ? s->cap * 2 : 64;
    while (cap < frames) cap *= 2;
    float *f = (float *)realloc(s->frames, sizeof(float) * SEG_FRAME * (size_t)cap);
    if (!f) return -1;
    s->frames = f;
    double *l = (double *)realloc(s->levels, sizeof(double) * (size_t)cap);
    if (!l) return -1;
    s->levels = l;
    unsigned char *sp = (unsigned char *)realloc(s->speech, (size_t)cap);
    if (!sp) return -1;
    s->speech = sp;
    s->cap = cap;
    return 0;
}

static void drop_front(segmenter *s, int k) {
    memmove(s->frames, s->frames + (size_t)k * SEG_FRAME, sizeof(float) * SEG_FRAME * (size_t)(s->n_frames - k));
    memmove(s->levels, s->levels + k, sizeof(double) * (size_t)(s->n_frames - k));
    memmove(s->speech, s->speech + k, (size_t)(s->n_frames - k));
    s->n_frames -= k;
    s->seg_start += (long long)k * SEG_FRAME;
}

/* Emit frames[:k]; frames after k carry over (max_len) or are dropped (silence endpoint / flush). */
static void emit(segmenter *s, int k, const char *reason, seg_cb cb, void *ud) {
    long long start = s->seg_start + (long long)k * SEG_FRAME;
    if (cb) cb(ud, s->frames, (long long)k * SEG_FRAME, s->seg_start, start, reason);
    int rest = s->n_frames - k;
    if (!strcmp(reason, "max_len")) { /* mid-speech cut: carry the remainder over, still in speech */
        memmove(s->frames, s->frames + (size_t)k * SEG_FRAME, sizeof(float) * SEG_FRAME * (size_t)rest);
        memmove(s->levels, s->levels + k, sizeof(double) * (size_t)rest);
        memmove(s->speech, s->speech + k, (size_t)rest);
        reset_segment(s, start);
        s->n_frames = rest;
        for (int i = 0; i < rest; i++) s->speech_count += s->speech[i];
        s->triggered = 1;
        s->version = 1;
    } else {
        reset_segment(s, start);
        s->seg_start = start + (long long)rest * SEG_FRAME;
    }
}

static int frame(segmenter *s, const float *audio, double level, seg_cb cb, void *ud) {
    update_floor(s, level);
    s->peak_db = fmax(s->peak_db, level);
    int is_speech = level > fmax(s->floor + s->margin_db, s->min_speech_db);
    if (reserve(s, s->n_frames + 1)) return -1;
    memcpy(s->frames + (size_t)s->n_frames * SEG_FRAME, audio, sizeof(float) * SEG_FRAME);
    s->levels[s->n_frames] = level;
    s->speech[s->n_frames] = (unsigned char)is_speech;
    s->n_frames++;
    s->version++;
    if (is_speech) { s->speech_count++; s->sil_run = 0; }
    else s->sil_run++;

    if (!s->triggered) {
        if (s->speech_count >= s->min_speech_frames) s->triggered = 1;
        else if (s->sil_run >= s->preroll_frames) {
            /* no speech yet: forget scattered clicks and keep only the pre-roll */
            int drop = s->n_frames - s->preroll_frames;
            if (drop > 0) drop_front(s, drop);
            s->speech_count = 0;
        }
        return 0;
    }
    if (s->sil_run >= s->silence_frames) {
        int keep = s->n_frames - s->sil_run + (s->tail_frames < s->sil_run ? s->tail_frames : s->sil_run);
        emit(s, keep, "silence", cb, ud);
        return 0;
    }
    if (s->n_frames >= s->max_frames) {
        int lo = imax(1, s->n_frames - s->cut_search_frames), cut = lo;
        for (int i = lo + 1; i < s->n_frames; i++)
            if (s->levels[i] < s->levels[cut]) cut = i; /* np.argmin: first minimum */
        emit(s, cut, "max_len", cb, ud);
    }
    return 0;
}

static double frame_level(const float *x) {
    double sq[SEG_FRAME];
    for (int j = 0; j < SEG_FRAME; j++) sq[j] = (double)x[j] * (double)x[j];
    return 10.0 * log10(pairwise_sum(sq, SEG_FRAME) / SEG_FRAME + 1e-10);
}

int seg_feed(segmenter *s, const float *x, long long n, seg_cb cb, void *ud) {
    if (n <= 0) return 0;
    s->total_samples += n;
    long long i = 0;
    if (s->n_pending) {
        long long take = SEG_FRAME - s->n_pending;
        if (take > n) take = n;
        memcpy(s->pending + s->n_pending, x, sizeof(float) * (size_t)take);
        s->n_pending += (int)take;
        i = take;
        if (s->n_pending < SEG_FRAME) return 0;
        s->n_pending = 0;
        float fr[SEG_FRAME];
        memcpy(fr, s->pending, sizeof fr);
        if (frame(s, fr, frame_level(fr), cb, ud)) return -1;
    }
    for (; i + SEG_FRAME <= n; i += SEG_FRAME)
        if (frame(s, x + i, frame_level(x + i), cb, ud)) return -1;
    if (i < n) {
        memcpy(s->pending, x + i, sizeof(float) * (size_t)(n - i));
        s->n_pending = (int)(n - i);
    }
    return 0;
}

int seg_flush(segmenter *s, seg_cb cb, void *ud) {
    int emitted = 0;
    if (s->triggered && s->n_frames) { emit(s, s->n_frames, "flush", cb, ud); emitted = 1; }
    else reset_segment(s, s->seg_start + (long long)s->n_frames * SEG_FRAME);
    s->n_pending = 0;
    return emitted;
}

int seg_offline(const seg_params *p, const float *x, long long n, seg_cb cb, void *ud) {
    segmenter *s = seg_new(p);
    if (!s) return -1;
    long long step = SEG_SR * 10;
    for (long long i = 0; i < n; i += step)
        if (seg_feed(s, x + i, n - i < step ? n - i : step, cb, ud)) { seg_free(s); return -1; }
    seg_flush(s, cb, ud);
    seg_free(s);
    return 0;
}
