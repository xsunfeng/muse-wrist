#include <pebble.h>
#include <ctype.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#define QUESTION_SIZE 512
#define ANSWER_SIZE 1537
#define MAX_PAGES 384
#define BLUE GColorFromHEX(0x0055ff)

#ifdef PBL_PLATFORM_BASALT
#define COMPACT 1
#else
#define COMPACT 0
#endif

enum { ASKING = 1, ANSWERED, FAILED, RETRYING, DELIVERED, REPLYING, CHECKING_REPLY };
typedef enum { HOME, REVIEW, WAIT, REPLY, ERROR } Screen;

static Window *s_window;
static Layer *s_ui;
static DictationSession *s_dictation;
enum { WAIT_SECONDS = 95, WAIT_STEPS = 4, WAIT_STEP_GAP = 2, RECOVERY_MS = 15000, WAIT_FRAME_MS = 250, DICTATION_TIMEOUT_MS = 24000 };
static AppTimer *s_deadline, *s_progress_timer, *s_dictation_timer;
static unsigned s_wait_ticks, s_wait_step;
static bool s_recovering_reply, s_muse_received;
#define TURN_STORE_KEY 1
static const char *s_wait_stage;
static GBitmap *s_thinking, *s_smile;
static GFont s_label, s_medium, s_body, s_body_bold;
static Screen s_screen, s_before_listen;
static uint32_t s_turn;
static bool s_link, s_dictating;
static bool s_warming, s_submit_after_warmup;
static char s_question[QUESTION_SIZE], s_answer[ANSWER_SIZE];
static const char *s_error_title;
static uint16_t s_pages[MAX_PAGES + 1];
static int s_page_count, s_page;

static bool is_round(void) {
  return PBL_IF_ROUND_ELSE(true, false);
}

static char *reading_text(void) {
  return s_screen == REVIEW ? s_question : s_answer;
}

static int previous_boundary(const char *text, int pos) {
  while (pos > 0 && (((unsigned char)text[pos] & 0xc0) == 0x80)) {
    --pos;
  }
  return pos;
}

static int page_end(char *text, int length, GRect box) {
  // Measure with the same Pebble font and wrapping as the draw call.
  int lo = 1, hi = length, best = 0;
  while (lo <= hi) {
    int mid = (lo + hi) / 2;
    int end = previous_boundary(text, mid);
    const char saved = text[end];
    text[end] = '\0';
    GSize fit = graphics_text_layout_get_content_size(text, s_body,
        GRect(0, 0, box.size.w, 2000), GTextOverflowModeWordWrap, GTextAlignmentLeft);
    text[end] = saved;
    if (fit.h <= box.size.h) {
      best = end;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best == 0) {
    best = 1;
    while (((unsigned char)text[best] & 0xc0) == 0x80) {
      ++best;
    }
  }
  // On Latin text avoid starting a new page halfway through a short word.
  if (best < length && isalnum((unsigned char)text[best]) && isalnum((unsigned char)text[best - 1])) {
    for (int i = best - 1; i > 0 && best - i < 20; --i) {
      if (isspace((unsigned char)text[i])) {
        return i + 1;
      }
    }
  }
  // Keep the common Chinese closing marks with the preceding glyph.
  const char *closing[] = {"，", "。", "！", "？", "、", "；", "：", "）", "》", "」"};
  if (best < length) {
    for (unsigned i = 0; i < sizeof(closing) / sizeof(closing[0]); ++i) {
      if (strncmp(text + best, closing[i], strlen(closing[i])) == 0) {
        int end = previous_boundary(text, best - 1);
        if (end > 0) {
          return end;
        }
        break;
      }
    }
  }
  return best;
}

// Isolated production-style preview: reserve only the text bands adjacent to
// the physical keys. The rest of the canvas belongs to the conversation.
enum { READING_ROWS = 6 };

static GRect reading_row(int i) {
  const bool round = is_round();
  const int w = COMPACT ? 144 : round ? 260 : 200;
  const int line = COMPACT ? 18 : 24;
  const int y = (COMPACT ? 34 : round ? 58 : 44) + i * line;
  const int left = round ? 35 : (COMPACT ? 7 : 10);
  const int right = w - (round ? 42 : COMPACT ? 27 : 34);
  return GRect(left, y, right - left, line);
}

static int next_reading_band(char *text, int pos, int len, GRect box) {
  if (pos >= len) return len;
  int end = pos + page_end(text + pos, len - pos, box);
  while (end < len && isspace((unsigned char)text[end])) ++end;
  return end;
}

static void paginate(void) {
  s_page = s_page_count = 0;
  if (s_screen != REVIEW && s_screen != REPLY && s_screen != ERROR) return;
  char *text = reading_text();
  const int len = strlen(text);
  int pos = 0;
  s_pages[0] = 0;
  while (pos < len && s_page_count < MAX_PAGES) {
    for (int i = 0; i < READING_ROWS && pos < len; ++i) pos = next_reading_band(text, pos, len, reading_row(i));
    s_pages[++s_page_count] = pos;
  }
}

static void screen(Screen next) {
  const bool notify = s_screen == WAIT && (next == REPLY || next == ERROR);
  s_screen = next;
  paginate();
  layer_mark_dirty(s_ui);
  if (notify) vibes_short_pulse();
}

static void draw_text(GContext *ctx, const char *text, GFont font, GColor color,
                      GRect box, GTextAlignment align) {
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, font, box, GTextOverflowModeWordWrap, align, NULL);
}

static void center(GContext *ctx, const char *text, GFont font, GColor color, int x, int y) {
  int width = COMPACT ? (s_screen == WAIT ? 136 : 120) : 188;
  draw_text(ctx, text, font, color, GRect(x - width / 2, y, width, 38), GTextAlignmentCenter);
}

static void bitmap(GContext *ctx, GBitmap *asset, int x, int y, int size) {
  if (asset) {
    graphics_context_set_compositing_mode(ctx, GCompOpSet);
    graphics_draw_bitmap_in_rect(ctx, asset, GRect(x, y, size, size));
  }
}

static void stroke(GContext *ctx, int x, int y, int a, int b) {
  graphics_draw_line(ctx, GPoint(x, y), GPoint(a, b));
}

static void draw_reading(GContext *ctx) {
  char *text = reading_text();
  const int limit = s_pages[s_page + 1];
  int pos = s_pages[s_page];
  for (int i = 0; i < READING_ROWS && pos < limit; ++i) {
    const GRect box = reading_row(i);
    const int end = next_reading_band(text, pos, limit, box);
    const char saved = text[end];
    text[end] = '\0';
    draw_text(ctx, text + pos, s_body, GColorBlack, box, GTextAlignmentLeft);
    text[end] = saved;
    pos = end;
  }
}

static void draw_action_bg(GContext *ctx, int w, int y) {
  graphics_context_set_fill_color(ctx, BLUE);
  if (!is_round()) {
    int bar = COMPACT ? 22 : 28;
    int half = y;
    graphics_fill_rect(ctx, GRect(w - bar, y - half, bar, 2 * half), 0, GCornerNone);
    return;
  }
  const int depth = 36;
  const int span = 101;
  int width = depth;
  const int radius = (span * span + depth * depth) / (2 * depth);
  for (int d = 0; d < span; ++d) {
    while (width && (radius - depth + width) * (radius - depth + width) + d*d > radius*radius) --width;
    if (!width) break;
    int x = w - width;
    graphics_fill_rect(ctx, GRect(x, y + d, width, 1), 0, GCornerNone);
    if (d) graphics_fill_rect(ctx, GRect(x, y - d, width, 1), 0, GCornerNone);
  }
}

// Hand-fitted, one bit per screen pixel, low bit on the left.
static const uint32_t mic_small[] = {
  0x70,0xf8,0xf8,0xf8,0xf8,0xf8,0x6fb,0x6fb,0x777,0x38e,0x1fc,0xf8,0x30,0x30,0x30
};
static const uint32_t mic_mid[] = {
  0x1c0,0x3e0,0x7f0,0x7f0,0x7f0,0x7f0,0x7f0,0x67f3,0x67f3,0x63e3,0x31c6,0x380e,0x1c1c,0xff8,0x3e0,0xc0,0xc0,0xc0
};
static const uint32_t mic_large[] = {
  0x700,0x1fc0,0x1fc0,0x3fe0,0x3fe0,0x3fe0,0x3fe0,0x3fe0,0x3fe0,0x3fe0,0x3fe0,0x73fe7,0x71fc7,0x71fc7,0x3870e,0x3800e,0x1c01c,0x1f07c,0xfff8,0x3fe0,0xf80,0x700,0x700,0x700,0x700
};
static void draw_mic(GContext *ctx, int x, int y, const uint32_t *rows, int height) {
  for (int row=0; row<height; ++row) {
    uint32_t bits = rows[row];
    for (int col=0; bits; ++col, bits >>= 1) {
      if (bits & 1) graphics_draw_pixel(ctx, GPoint(x+col, y+row));
    }
  }
}

static void draw_side_keys(GContext *ctx, int w, int h) {
  const bool round = is_round();
  const bool group = s_page_count > 1;
  const int y = h / 2;
  const int x = w - (round ? 18 : COMPACT ? 11 : 14);
  draw_action_bg(ctx, w, y);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_context_set_stroke_color(ctx, GColorWhite);
  if (s_screen == REVIEW) {
    const int cx = round ? x-1 : x;
    graphics_context_set_stroke_width(ctx, 3);
    stroke(ctx, cx-7, y-1, cx-2, y+4);
    stroke(ctx, cx-2, y+4, cx+7, y-5);
    graphics_context_set_stroke_color(ctx, GColorDarkGray);
    if (round) {
      draw_mic(ctx, 8, y-12, mic_large, 25);
    } else if (COMPACT) {
      draw_mic(ctx, 5, 10, mic_small, 15);
    } else {
      draw_mic(ctx, 8, 18, mic_mid, 18);
    }
    graphics_context_set_stroke_color(ctx, GColorWhite);
  } else if (s_screen == REPLY) {
    const int left = x - (COMPACT ? 8 : round ? 9 : 11);
    const int top = y - (COMPACT ? 9 : 14);
    const int plus = left + (COMPACT ? 10 : 16);
    if (COMPACT) {
      draw_mic(ctx, left, top+4, mic_small, 15);
    } else {
      draw_mic(ctx, left, y-12, mic_large, 25);
    }
    graphics_fill_rect(ctx, GRect(plus, top+2, 7, 2), 0, GCornerNone);
    graphics_fill_rect(ctx, GRect(plus+3, top, 2, 7), 0, GCornerNone);
  } else if (COMPACT) {
    draw_mic(ctx, x-7, y-9, mic_mid, 18);
  } else {
    draw_mic(ctx, x-9, y-12, mic_large, 25);
  }
  if (group) {
    const int ax = round ? w - 19 : x;
    const int up = round ? 86 : COMPACT ? 43 : 57;
    const int down = h - up;
    const int k = COMPACT ? 6 : 7;
    graphics_context_set_stroke_width(ctx, COMPACT ? 2 : 3);
    if (s_page > 0) {
      stroke(ctx,ax-k,up+3,ax,up-3);
      stroke(ctx,ax,up-3,ax+k,up+3);
    }
    if (s_page + 1 < s_page_count) {
      stroke(ctx,ax-k,down-3,ax,down+3);
      stroke(ctx,ax,down+3,ax+k,down-3);
    }
    graphics_context_set_stroke_width(ctx, 1);
    char count[18];
    snprintf(count, sizeof(count), "%d / %d", s_page + 1, s_page_count);
    center(ctx, count, s_medium, GColorDarkGray, round ? w / 2 : (w - (COMPACT ? 22 : 28)) / 2, h - (round ? 29 : COMPACT ? 20 : 25));
  }
  graphics_context_set_stroke_width(ctx, 1);
}

#include "jolly_home.h"

#include "wordmark.h"

static void draw_wordmark(GContext *ctx, int mid) {
  const uint8_t *data = COMPACT ? mark_small : mark_large;
  const int width = COMPACT ? 64 : 88;
  const int height = COMPACT ? 22 : 31;
  const int top = COMPACT ? 30 : (is_round() ? 43 : 42);
  const GColor colors[] = {GColorWhite, GColorFromHEX(0xAAAAFF), GColorFromHEX(0x55AAFF), BLUE};
  for (int y = 0, i = 0; y < height; ++y) {
    for (int x = 0; x < width; ++x, ++i) {
      int shade = (data[i / 4] >> (2 * (i % 4))) & 3;
      if (!shade) continue;
      graphics_context_set_stroke_color(ctx, colors[shade]);
      graphics_draw_pixel(ctx, GPoint(mid - width / 2 + x, top + y));
    }
  }
}

static void draw_home(GContext *ctx, int mid, int bottom) {
  // Keep the round portrait at 110% and drop the 100% rectangular portraits slightly.
  const int scale = COMPACT ? 2350 : (is_round() ? 4180 : 3350);
  const int left = mid - 24 * scale / 1000;
  const int top = bottom - 40 * scale / 1000 + (is_round() ? 0 : (COMPACT ? 4 : 6));
  for (unsigned i = 0; i < sizeof(s_home_runs) / sizeof(s_home_runs[0]); ++i) {
    const uint8_t *run = s_home_runs[i];
    int x = run[0] * scale / 1000, y = run[1] * scale / 1000;
    int width = (run[0] + run[2]) * scale / 1000 - x;
    int height = (run[1] + 1) * scale / 1000 - y;
    graphics_context_set_fill_color(ctx, (GColor){.argb = run[3]});
    graphics_fill_rect(ctx, GRect(left + x, top + y, width, height), 0, GCornerNone);
  }
}

static void draw(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);
  bool round = is_round();
  int mid = b.size.w / 2;
  if (!is_round() && s_screen != WAIT) {
    mid -= COMPACT ? 11 : 14;
    if (s_screen == REVIEW) mid += COMPACT ? 8 : 11;
  }
  int top = COMPACT ? 5 : (round ? 24 : 10);
  if (round && s_screen == HOME) top = 12;
  int icon_y = COMPACT ? 39 : (round ? 78 : 61);
  const char *title = s_screen == HOME ? "Ask" : "Muse Wrist";
  if (s_screen == REPLY) {
    title = "Muse Reply";
    GSize label = graphics_text_layout_get_content_size(title, s_body_bold, GRect(0, 0, 180, 40),
        GTextOverflowModeWordWrap, GTextAlignmentLeft);
    const int badge_size = 24, gap = 7;
    int x = mid - (badge_size + gap + label.w) / 2;
    // Nudge the badge above the title’s measured center for optical alignment.
    bitmap(ctx, s_smile, x, top + (COMPACT ? 1 : 5), badge_size);
    draw_text(ctx, title, s_body_bold, GColorBlack, GRect(x + badge_size + gap, top, label.w + 4, 36),
              GTextAlignmentLeft);
  } else {
    if (s_screen == WAIT) title = "Muse Thinking";
    if (s_screen == REVIEW) title = "Confirm";
    if (s_screen == ERROR) title = s_error_title;
    center(ctx, title, s_body_bold, GColorBlack, mid, top);
  }
  if (s_screen == HOME) {
    draw_wordmark(ctx, mid);
    draw_home(ctx, mid, b.size.h);
    int y = COMPACT ? 139 : (round ? 201 : 184);
    draw_side_keys(ctx, b.size.w, b.size.h);
  } else if (s_screen == WAIT) {
    static const uint8_t nod[] = {0, 0, 1, 2, 2, 1};
    int frame = s_wait_ticks % 6;
    bitmap(ctx, s_thinking, mid - 32, icon_y + nod[frame], 64);
    for (int i = 0; i < 3; ++i) {
      graphics_context_set_fill_color(ctx, i == frame / 2 ? BLUE : GColorLightGray);
      graphics_fill_circle(ctx, GPoint(mid + 32 + i * 6, icon_y + 13 - i * 3), 1);
    }
    center(ctx, s_wait_stage, s_body, GColorBlack, mid, icon_y + 73);
    const int width = COMPACT ? 88 : 120;
    const int x = mid - width / 2, y = icon_y + (COMPACT ? 108 : 114);
    // Pulse only the unconfirmed segment, never the completed ones.
    const GColor current = frame < 3 ? GColorFromHEX(0x00AAFF) : GColorFromHEX(0xAAAAFF);
    for (unsigned i = 0; i < WAIT_STEPS; ++i) {
      const int start = width * (int)i / WAIT_STEPS;
      const int end = width * (int)(i + 1) / WAIT_STEPS;
      graphics_context_set_fill_color(ctx, i < s_wait_step ? BLUE :
          i == s_wait_step ? current : GColorLightGray);
      graphics_fill_rect(ctx, GRect(x + start, y, end - start - (i + 1 < WAIT_STEPS ? WAIT_STEP_GAP : 0), 4), 0, GCornerNone);
    }
  } else {
    if (s_page_count > 0) draw_reading(ctx);
    draw_side_keys(ctx, b.size.w, b.size.h);
  }
}

static void fail(const char *title, const char *body) {
  s_error_title = title;
  snprintf(s_answer, sizeof(s_answer), "%s", body);
  screen(ERROR);
}

static void clear_deadline(void) {
  if (s_progress_timer) {
    app_timer_cancel(s_progress_timer);
    s_progress_timer = NULL;
  }
  if (s_deadline) {
    app_timer_cancel(s_deadline);
    s_deadline = NULL;
  }
}

static void check_original_turn(void) {
  DictionaryIterator *out = NULL;
  if (app_message_outbox_begin(&out) == APP_MSG_OK &&
      dict_write_uint32(out, MESSAGE_KEY_Turn, s_turn) == DICT_OK &&
      dict_write_uint32(out, MESSAGE_KEY_Check, 1) == DICT_OK) {
    app_message_outbox_send();
  }
}

static void wait_tick(void *context) {
  s_progress_timer = NULL;
  if (s_screen != WAIT || !s_deadline) return;
  ++s_wait_ticks;
  if (s_muse_received && !s_recovering_reply &&
      (s_wait_ticks == 20000 / WAIT_FRAME_MS || s_wait_ticks == 45000 / WAIT_FRAME_MS)) {
    check_original_turn();
  }
  layer_mark_dirty(s_ui);
  s_progress_timer = app_timer_register(WAIT_FRAME_MS, wait_tick, NULL);
}

static void timed_out(void *context) {
  s_deadline = NULL;
  clear_deadline();
  fail("No reply yet", "Check the Pebble chat in Muse before sending again.");
}

static bool is_integer32(const Tuple *tuple) {
  return tuple && tuple->length == sizeof(uint32_t) &&
      (tuple->type == TUPLE_INT || tuple->type == TUPLE_UINT);
}

static void received(DictionaryIterator *iter, void *context) {
  const Tuple *turn = dict_find(iter, MESSAGE_KEY_Turn);
  const Tuple *status = dict_find(iter, MESSAGE_KEY_Status);
  const Tuple *answer = dict_find(iter, MESSAGE_KEY_Answer);
  if (s_screen != WAIT || !is_integer32(turn) || turn->value->uint32 != s_turn || !is_integer32(status)) {
    return;
  }
  if (status->value->int32 == 8) {
    if (!s_recovering_reply) {
      s_recovering_reply = true;
      if (s_deadline) app_timer_cancel(s_deadline);
      s_deadline = app_timer_register(RECOVERY_MS, timed_out, NULL);
      s_wait_stage = "Checking last reply";
      layer_mark_dirty(s_ui);
    }
    return;
  }
  if (s_recovering_reply && status->value->int32 != ANSWERED && status->value->int32 != FAILED) return;
  const char *stage = NULL;
  unsigned step = s_wait_step;
  switch (status->value->int32) {
    case ASKING: step = 1; stage = "Phone received"; break;
    case RETRYING: stage = "Retrying relay"; break;
    case DELIVERED: step = 2; s_muse_received = true; stage = "Muse received"; break;
    case REPLYING: step = 3; s_muse_received = true; stage = "Muse is replying"; break;
    case CHECKING_REPLY: stage = "Checking reply"; break;
  }
  if (stage) {
    if (step < s_wait_step) return;  // Ignore delayed lower milestones.
    s_wait_step = step;
    s_wait_stage = stage;
    layer_mark_dirty(s_ui);
    return;
  }
  if (!answer || answer->type != TUPLE_CSTRING || !answer->length ||
      answer->value->cstring[answer->length - 1] != '\0') return;
  if (status->value->int32 == ANSWERED) {
    clear_deadline();
    snprintf(s_answer, sizeof(s_answer), "%s", answer->value->cstring);
    screen(REPLY);
  } else if (status->value->int32 == FAILED) {
    clear_deadline();
    fail("Request issue", answer->value->cstring);
  }
}

static void submit(void);

static void warm_up(void) {
  // Never block the dictation UI on the optional wake request.
  DictionaryIterator *out = NULL;
  if (!s_warming && app_message_outbox_begin(&out) == APP_MSG_OK &&
      dict_write_uint32(out, MESSAGE_KEY_Warmup, 1) == DICT_OK) {
    s_warming = app_message_outbox_send() == APP_MSG_OK;
  }
}

static void warmup_finished(void) {
  s_warming = false;
  if (s_submit_after_warmup) {
    s_submit_after_warmup = false;
    if (s_screen == WAIT) submit();
  }
}

static void send_completed(DictionaryIterator *iter, void *context) {
  if (iter && dict_find(iter, MESSAGE_KEY_Warmup)) warmup_finished();
}

static void send_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  if (iter && dict_find(iter, MESSAGE_KEY_Warmup)) {
    // An optional warmup NACK never fails the draft. Send if already confirmed.
    warmup_finished();
    return;
  }
  if (iter && dict_find(iter, MESSAGE_KEY_Check)) return;
  const Tuple *turn = iter ? dict_find(iter, MESSAGE_KEY_Turn) : NULL;
  if (s_screen == WAIT && is_integer32(turn) && turn->value->uint32 == s_turn) {
    clear_deadline();
    fail("Phone offline", "Keep your phone nearby and check that Pebble is connected.");
  }
}

static void clear_dictation_timer(void) {
  if (s_dictation_timer) {
    app_timer_cancel(s_dictation_timer);
    s_dictation_timer = NULL;
  }
}

static void cancel_dictation(void) {
  clear_dictation_timer();
  s_dictating = false;
  dictation_session_stop(s_dictation);
}

static void dictation_timed_out(void *context) {
  s_dictation_timer = NULL;
  if (!s_dictating) return;
  cancel_dictation();
  fail("Dictation timed out", "Nothing sent. Press Select to speak again.");
}

static void dictated(DictationSession *session, DictationSessionStatus status, char *text, void *context) {
  if (!s_dictating) return;
  clear_dictation_timer();
  s_dictating = false;
  if (status == DictationSessionStatusSuccess && text && *text) {
    snprintf(s_question, sizeof(s_question), "%s", text);
    screen(REVIEW);
  } else if (status == DictationSessionStatusFailureTranscriptionRejected) {
    screen(s_before_listen);
  } else {
    fail("Not sent", "No transcription. Press Select to try again.");
  }
}

static void listen(void) {
  if (!s_ui) return;
  if (s_link && !s_dictation) {
    s_dictation = dictation_session_create(QUESTION_SIZE, dictated, NULL);
    if (s_dictation) {
      dictation_session_enable_confirmation(s_dictation, false);
      dictation_session_enable_error_dialogs(s_dictation, false);
    }
  }
  if (!s_dictation || !s_link) {
    fail("Phone offline", "Dictation or the phone link is not available.");
    return;
  }
  s_dictating = true;
  if (dictation_session_start(s_dictation) != DictationSessionStatusSuccess) {
    s_dictating = false;
    fail("Not sent", "Could not start dictation. Check the phone connection.");
  } else {
    s_dictation_timer = app_timer_register(DICTATION_TIMEOUT_MS, dictation_timed_out, NULL);
    warm_up();
  }
}

static void submit(void) {
  if (s_warming) {
    // Pebble has one AppMessage outbox. Do not drop a fast, confirmed Send
    // if it follows dictation before the tiny Warmup packet has been ACKed.
    s_submit_after_warmup = true;
    s_wait_ticks = 0;
    s_wait_stage = "Sending to phone";
    screen(WAIT);
    return;
  }
  // Persist only the counter, never the draft or the reply. A relaunch must
  // not reuse a Turn that the phone may still associate with a cached result.
  ++s_turn;
  persist_write_int(TURN_STORE_KEY, (int32_t)s_turn);
  DictionaryIterator *out = NULL;
  if (app_message_outbox_begin(&out) != APP_MSG_OK ||
      dict_write_uint32(out, MESSAGE_KEY_Turn, s_turn) != DICT_OK ||
      dict_write_cstring(out, MESSAGE_KEY_Question, s_question) != DICT_OK ||
      app_message_outbox_send() != APP_MSG_OK) {
    fail("Not sent", "The phone did not accept the request.");
    return;
  }
  s_question[0] = '\0';
  s_wait_ticks = 0;
  s_wait_step = 0;
  s_recovering_reply = s_muse_received = false;
  s_wait_stage = "Sending to phone";
  screen(WAIT);
  s_deadline = app_timer_register(WAIT_SECONDS * 1000, timed_out, NULL);
  s_progress_timer = app_timer_register(WAIT_FRAME_MS, wait_tick, NULL);
}

static void select_click(ClickRecognizerRef recognizer, void *context) {
  if (s_dictating) return;
  if (s_screen == REVIEW) {
    submit();
  } else if (s_screen == HOME || s_screen == REPLY || s_screen == ERROR) {
    s_before_listen = s_screen;
    listen();
  }
}

static void back_click(ClickRecognizerRef recognizer, void *context) {
  if (s_dictating) return;
  if (s_screen == REVIEW) {
    s_question[0] = '\0';
    listen();
  } else {
    window_stack_pop(true);
  }
}

static void page_click(ClickRecognizerRef recognizer, void *context) {
  if (s_dictating) return;
  int next = s_page + (click_recognizer_get_button_id(recognizer) == BUTTON_ID_UP ? -1 : 1);
  if (next >= 0 && next < s_page_count) {
    s_page = next;
    layer_mark_dirty(s_ui);
  }
}

static void clicks(void *context) {
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_single_click_subscribe(BUTTON_ID_BACK, back_click);
  window_single_click_subscribe(BUTTON_ID_UP, page_click);
  window_single_click_subscribe(BUTTON_ID_DOWN, page_click);
}

static void load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_ui = layer_create(layer_get_bounds(root));
  if (!s_ui) return;
  layer_set_update_proc(s_ui, draw);
  layer_add_child(root, s_ui);
  s_label = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  s_medium = fonts_get_system_font(FONT_KEY_GOTHIC_14);
  s_body = fonts_get_system_font(COMPACT ? FONT_KEY_GOTHIC_18 : FONT_KEY_GOTHIC_24);
  s_body_bold = fonts_get_system_font(COMPACT ? FONT_KEY_GOTHIC_18_BOLD : FONT_KEY_GOTHIC_24_BOLD);
  s_thinking = gbitmap_create_with_resource(RESOURCE_ID_JOLLY_THINKING);
  s_smile = gbitmap_create_with_resource(RESOURCE_ID_JOLLY_SMILE);
  app_message_register_inbox_received(received);
  app_message_register_outbox_failed(send_failed);
  app_message_register_outbox_sent(send_completed);
  s_link = app_message_open(ANSWER_SIZE + 64, 576) == APP_MSG_OK;
  s_turn = (uint32_t)time(NULL);
  if (persist_exists(TURN_STORE_KEY)) {
    const uint32_t saved = (uint32_t)persist_read_int(TURN_STORE_KEY);
    if (saved > s_turn) s_turn = saved;
  }
  screen(HOME);
}

static void unload(Window *window) {
  app_message_deregister_callbacks();
  s_warming = s_submit_after_warmup = false;
  clear_deadline();
  clear_dictation_timer();
  if (s_dictation) {
    if (s_dictating) {
      s_dictating = false;
      dictation_session_stop(s_dictation);
    }
    dictation_session_destroy(s_dictation);
    s_dictation = NULL;
  }
  gbitmap_destroy(s_thinking);
  gbitmap_destroy(s_smile);
  layer_destroy(s_ui);
  s_ui = NULL;
}

int main(void) {
  s_window = window_create();
  if (!s_window) return 1;
  window_set_background_color(s_window, GColorWhite);
  window_set_click_config_provider(s_window, clicks);
  window_set_window_handlers(s_window, (WindowHandlers){.load = load, .unload = unload});
  window_stack_push(s_window, true);
  if (launch_reason() == APP_LAUNCH_QUICK_LAUNCH &&
      launch_get_quick_launch_action() == APP_QUICK_LAUNCH_ACTION_HOLD) {
    s_before_listen = HOME;
    listen();
  }
  app_event_loop();
  window_destroy(s_window);
  return 0;
}
