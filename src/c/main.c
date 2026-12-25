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
enum { WAIT_SECONDS = 95, WAIT_BAR_SECONDS = 10, WAIT_BAR_GAP = 8, RECOVERY_MS = 15000, WAIT_FRAME_MS = 250, DICTATION_TIMEOUT_MS = 24000 };
static AppTimer *s_deadline, *s_progress_timer, *s_dictation_timer;
static unsigned s_wait_ticks;
static bool s_recovering_reply;
static const char *s_wait_stage;
static GBitmap *s_jolly, *s_thinking, *s_smile;
static GFont s_label, s_medium, s_body, s_body_bold;
static Screen s_screen, s_before_listen;
static uint32_t s_turn;
static bool s_link, s_dictating;
static char s_question[QUESTION_SIZE], s_answer[ANSWER_SIZE], s_page_text[ANSWER_SIZE];
static const char *s_error_title;
static uint16_t s_pages[MAX_PAGES + 1];
static int s_page_count, s_page;

static bool is_round(void) {
  return PBL_IF_ROUND_ELSE(true, false);
}

static const char *reading_text(void) {
  return s_screen == REVIEW ? s_question : s_answer;
}

static GRect reading_box(void) {
  if (COMPACT) {
    return GRect(8, 36, 108, s_screen == REVIEW ? 78 : 91);
  }
  if (is_round()) {
    return GRect(39, 72, 166, s_screen == REVIEW ? 119 : 128);
  }
  return GRect(12, 57, 145, s_screen == REVIEW ? 116 : 124);
}

static int previous_boundary(const char *text, int pos) {
  while (pos > 0 && (((unsigned char)text[pos] & 0xc0) == 0x80)) {
    --pos;
  }
  return pos;
}

static int page_end(const char *text, int length, GRect box) {
  // Measure with the same Pebble font and wrapping as the draw call.
  int lo = 1, hi = length, best = 0;
  while (lo <= hi) {
    int mid = (lo + hi) / 2;
    int end = previous_boundary(text, mid);
    memcpy(s_page_text, text, end);
    s_page_text[end] = '\0';
    GSize fit = graphics_text_layout_get_content_size(s_page_text, s_body,
        GRect(0, 0, box.size.w, 2000), GTextOverflowModeWordWrap, GTextAlignmentLeft);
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

static void paginate(void) {
  s_page = 0;
  s_page_count = 0;
  if (s_screen != REVIEW && s_screen != REPLY && s_screen != ERROR) {
    return;
  }
  const char *text = reading_text();
  int pos = 0, len = strlen(text);
  GRect box = reading_box();
  s_pages[0] = 0;
  while (pos < len && s_page_count < MAX_PAGES) {
    pos += page_end(text + pos, len - pos, box);
    while (pos < len && isspace((unsigned char)text[pos])) {
      ++pos;
    }
    s_pages[++s_page_count] = pos;
  }
}

static void screen(Screen next) {
  s_screen = next;
  paginate();
  layer_mark_dirty(s_ui);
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

static void draw_rail(GContext *ctx, int width, int height) {
  int rail_width = is_round() ? 40 : (COMPACT ? 20 : 32);
  int left = width - rail_width;
  graphics_context_set_fill_color(ctx, BLUE);
  if (is_round()) {
    // Pebble's circular framebuffer clips this band to the physical display.
    for (int row = 0; row < height; ++row) {
      int dy = row - height / 2;
      int edge = left - 1 + dy * dy / 420;
      if (edge < width) {
        graphics_fill_rect(ctx, GRect(edge, row, width - edge, 1), 0, GCornerNone);
      }
    }
  } else {
    graphics_fill_rect(ctx, GRect(left, 0, rail_width, height), 0, GCornerNone);
  }
  int x = left + (is_round() ? 18 : rail_width / 2), y = height / 2;
  graphics_context_set_stroke_color(ctx, GColorWhite);
  graphics_context_set_stroke_width(ctx, 2);
  if (s_screen == REVIEW) {
    stroke(ctx, x - 7, y, x - 2, y + 5);
    stroke(ctx, x - 2, y + 5, x + 8, y - 5);
  } else {
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_rect(ctx, GRect(x - 3, y - 9, 7, 13), 3, GCornersAll);
    stroke(ctx, x - 6, y, x - 6, y + 3);
    stroke(ctx, x + 6, y, x + 6, y + 3);
    stroke(ctx, x - 6, y + 3, x - 3, y + 6);
    stroke(ctx, x + 6, y + 3, x + 3, y + 6);
    stroke(ctx, x - 3, y + 6, x + 3, y + 6);
    stroke(ctx, x, y + 6, x, y + 10);
    stroke(ctx, x - 4, y + 10, x + 4, y + 10);
  }
  graphics_context_set_stroke_width(ctx, 1);
}

static void draw_footer(GContext *ctx, int mid, int display_mid) {
  bool round = is_round();
  if (s_screen == REVIEW) {
    int y = COMPACT ? 116 : (round ? 195 : 175);
    display_mid -= 6;
    const int half_width = COMPACT ? 65 : 84, gutter = 7;
    const int select_width = COMPACT ? 45 : half_width;
    const int back = display_mid - half_width - gutter, select = display_mid + gutter;
    draw_text(ctx, "BACK", s_label, GColorDarkGray, GRect(back, y, half_width, 17), GTextAlignmentRight);
    draw_text(ctx, "Speak again", s_label, GColorDarkGray, GRect(back, y + 15, half_width, 18), GTextAlignmentRight);
    draw_text(ctx, "SELECT", s_label, BLUE, GRect(select, y, select_width, 17), GTextAlignmentLeft);
    draw_text(ctx, "Send", s_label, BLUE, GRect(select, y + 15, select_width, 18), GTextAlignmentLeft);
  } else {
    const char *label = s_screen == REPLY ? "SELECT: FOLLOW UP" : "SELECT: SPEAK";
    center(ctx, label, s_label, BLUE, mid, COMPACT ? 130 : (round ? 204 : 184));
  }
  if (s_page_count > 1) {
    char page[26];
    snprintf(page, sizeof(page), "%d / %d", s_page + 1, s_page_count);
    int y = COMPACT ? 150 : (round ? 233 : 207);
    center(ctx, page, s_label, GColorDarkGray, mid, y);
    graphics_context_set_stroke_color(ctx, s_page ? GColorDarkGray : GColorLightGray);
    stroke(ctx, mid - 32, y + 10, mid - 28, y + 6);
    stroke(ctx, mid - 28, y + 6, mid - 24, y + 10);
    graphics_context_set_stroke_color(ctx, s_page + 1 < s_page_count ? GColorDarkGray : GColorLightGray);
    stroke(ctx, mid + 24, y + 6, mid + 28, y + 10);
    stroke(ctx, mid + 28, y + 10, mid + 32, y + 6);
  }
}

static void draw(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);
  bool round = is_round();
  bool rail = s_screen != WAIT;
  int mid = b.size.w / 2 - (rail ? (round ? 12 : (COMPACT ? 10 : 16)) : 0);
  int top = COMPACT ? 5 : (round ? 34 : 20);
  int icon_y = COMPACT ? 39 : (round ? 78 : 61);
  const char *title = "Muse Wrist";
  if (rail) {
    draw_rail(ctx, b.size.w, b.size.h);
  }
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
    if (s_screen == REVIEW) title = "Check Question";
    if (s_screen == ERROR) title = s_error_title;
    center(ctx, title, s_body_bold, GColorBlack, mid, top);
  }
  graphics_context_set_stroke_color(ctx, GColorLightGray);
  int rule_y = top + (COMPACT ? 25 : 33);
  stroke(ctx, mid - 17, rule_y, mid + 17, rule_y);
  if (s_screen == HOME) {
    bitmap(ctx, s_jolly, mid - 48, COMPACT ? 32 : (round ? 72 : 55), 96);
    center(ctx, "Ask Muse", s_body_bold, GColorBlack, mid, COMPACT ? 128 : (round ? 171 : 153));
    center(ctx, "SELECT: SPEAK", s_label, BLUE, mid, COMPACT ? 149 : (round ? 207 : 188));
  } else if (s_screen == WAIT) {
    static const uint8_t nod[] = {0, 0, 1, 2, 2, 1};
    int frame = s_wait_ticks % 6;
    unsigned seconds = s_wait_ticks * WAIT_FRAME_MS / 1000;
    bitmap(ctx, s_thinking, mid - 32, icon_y + nod[frame], 64);
    for (int i = 0; i < 3; ++i) {
      graphics_context_set_fill_color(ctx, i == frame / 2 ? BLUE : GColorLightGray);
      graphics_fill_circle(ctx, GPoint(mid + 32 + i * 6, icon_y + 13 - i * 3), 1);
    }
    center(ctx, s_wait_stage, s_body_bold, GColorBlack, mid, icon_y + 73);
    char elapsed[20];
    snprintf(elapsed, sizeof(elapsed), "%us elapsed", seconds);
    center(ctx, elapsed, s_medium, GColorDarkGray, mid, icon_y + (COMPACT ? 96 : 112));
    const int width = COMPACT ? 88 : 120;
    const int x = mid - width / 2, y = icon_y + (COMPACT ? 119 : 140);
    graphics_context_set_fill_color(ctx, GColorLightGray);
    graphics_fill_rect(ctx, GRect(x, y, width, 4), 0, GCornerNone);
    if (seconds > 0) {
      graphics_context_set_fill_color(ctx, BLUE);
      graphics_fill_rect(ctx, GRect(x, y, (width - WAIT_BAR_GAP) * (seconds < WAIT_BAR_SECONDS ? seconds : WAIT_BAR_SECONDS) / WAIT_BAR_SECONDS, 4), 0, GCornerNone);
    }
  } else {
    if (s_page_count > 0) {
      int from = s_pages[s_page], len = s_pages[s_page + 1] - from;
      memcpy(s_page_text, reading_text() + from, len);
      s_page_text[len] = '\0';
      draw_text(ctx, s_page_text, s_body, GColorBlack, reading_box(), GTextAlignmentLeft);
    }
    draw_footer(ctx, mid, b.origin.x + b.size.w / 2);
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

static void wait_tick(void *context) {
  s_progress_timer = NULL;
  if (s_screen != WAIT || !s_deadline) return;
  ++s_wait_ticks;
  layer_mark_dirty(s_ui);
  s_progress_timer = app_timer_register(WAIT_FRAME_MS, wait_tick, NULL);
}

static void timed_out(void *context) {
  s_deadline = NULL;
  clear_deadline();
  fail("NO REPLY YET", "Check the Pebble chat in Muse before sending again.");
}

static void received(DictionaryIterator *iter, void *context) {
  const Tuple *turn = dict_find(iter, MESSAGE_KEY_Turn);
  const Tuple *status = dict_find(iter, MESSAGE_KEY_Status);
  const Tuple *answer = dict_find(iter, MESSAGE_KEY_Answer);
  if (s_screen != WAIT || !turn || turn->value->uint32 != s_turn || !status) {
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
  switch (status->value->int32) {
    case ASKING: stage = "Phone received"; break;
    case RETRYING: stage = "Retrying relay"; break;
    case DELIVERED: stage = "Muse received"; break;
    case REPLYING: stage = "Muse is replying"; break;
    case CHECKING_REPLY: stage = "Checking reply"; break;
  }
  if (stage) {
    s_wait_stage = stage;
    layer_mark_dirty(s_ui);
    return;
  }
  if (!answer || answer->type != TUPLE_CSTRING) return;
  if (status->value->int32 == ANSWERED) {
    clear_deadline();
    snprintf(s_answer, sizeof(s_answer), "%s", answer->value->cstring);
    screen(REPLY);
  } else if (status->value->int32 == FAILED) {
    clear_deadline();
    fail("MUSE WRIST", answer->value->cstring);
  }
}

static void send_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  if (s_screen == WAIT) {
    clear_deadline();
    fail("PHONE OFFLINE", "Keep your phone nearby and check that Pebble is connected.");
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
  fail("DICTATION TIMEOUT", "Nothing sent. Press Select to speak again.");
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
    fail("NOT SENT", "No transcription. Press Select to try again.");
  }
}

static void listen(void) {
  if (!s_dictation || !s_link) {
    fail("PHONE OFFLINE", "Dictation or the phone link is not available.");
    return;
  }
  s_dictating = true;
  if (dictation_session_start(s_dictation) != DictationSessionStatusSuccess) {
    s_dictating = false;
    fail("NOT SENT", "Could not start dictation. Check the phone connection.");
  } else {
    s_dictation_timer = app_timer_register(DICTATION_TIMEOUT_MS, dictation_timed_out, NULL);
  }
}

static void submit(void) {
  DictionaryIterator *out = NULL;
  if (app_message_outbox_begin(&out) != APP_MSG_OK ||
      dict_write_uint32(out, MESSAGE_KEY_Turn, ++s_turn) != DICT_OK ||
      dict_write_cstring(out, MESSAGE_KEY_Question, s_question) != DICT_OK ||
      app_message_outbox_send() != APP_MSG_OK) {
    fail("NOT SENT", "The phone did not accept the request.");
    return;
  }
  s_question[0] = '\0';
  s_wait_ticks = 0;
  s_recovering_reply = false;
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
  layer_set_update_proc(s_ui, draw);
  layer_add_child(root, s_ui);
  s_label = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  s_medium = fonts_get_system_font(FONT_KEY_GOTHIC_14);
  s_body = fonts_get_system_font(COMPACT ? FONT_KEY_GOTHIC_18 : FONT_KEY_GOTHIC_24);
  s_body_bold = fonts_get_system_font(COMPACT ? FONT_KEY_GOTHIC_18_BOLD : FONT_KEY_GOTHIC_24_BOLD);
  s_jolly = gbitmap_create_with_resource(RESOURCE_ID_JOLLY_FULL);
  s_thinking = gbitmap_create_with_resource(RESOURCE_ID_JOLLY_THINKING);
  s_smile = gbitmap_create_with_resource(RESOURCE_ID_JOLLY_SMILE);
  s_dictation = dictation_session_create(QUESTION_SIZE, dictated, NULL);
  if (s_dictation) {
    dictation_session_enable_confirmation(s_dictation, false);
  }
  app_message_register_inbox_received(received);
  app_message_register_outbox_failed(send_failed);
  s_link = app_message_open(ANSWER_SIZE + 64, 576) == APP_MSG_OK;
  s_turn = (uint32_t)time(NULL);
  screen(HOME);
}

static void unload(Window *window) {
  app_message_deregister_callbacks();
  clear_deadline();
  clear_dictation_timer();
  if (s_dictation) dictation_session_destroy(s_dictation);
  gbitmap_destroy(s_jolly);
  gbitmap_destroy(s_thinking);
  gbitmap_destroy(s_smile);
  layer_destroy(s_ui);
}

int main(void) {
  s_window = window_create();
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
}
