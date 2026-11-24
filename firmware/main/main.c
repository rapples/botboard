// USB HID (DISARMED at boot) + Wi-Fi setup over the UART console using JSON lines.
// Setup commands (one JSON object per line, from the browser or any serial tool):
//   {"cmd":"info"}  {"cmd":"scan"}  {"cmd":"wifi","ssid":"..","pass":".."}  {"cmd":"token","value":".."}
// Bench letters still work: a=arm d=disarm x=type x m=mouse +10px n=Win+R notepad
// The Wi-Fi password is never logged and is saved to NVS only after the network gives us an IP.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "nvs_flash.h"
#include "cJSON.h"
#include "esp_websocket_client.h"
#include "esp_crt_bundle.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "tinyusb.h"
#include "class/hid/hid_device.h"

static const char *TAG = "botboard";
#define NVS_NS "bb"
// Primary link: wss on 443, so it transits like ordinary HTTPS on networks that block other ports.
#define SERVER_WS_URL "wss://botboard.internethounds.com/device"
static volatile bool armed = false; // boots disarmed; no input leaves the board until armed

// ---------- USB HID ----------
static const uint8_t kbd_report_desc[] = {TUD_HID_REPORT_DESC_KEYBOARD()};
static const uint8_t mouse_report_desc[] = {TUD_HID_REPORT_DESC_MOUSE()};

#define CFG_LEN (TUD_CONFIG_DESC_LEN + 2 * TUD_HID_DESC_LEN)
static const uint8_t cfg_desc[] = {
    TUD_CONFIG_DESCRIPTOR(1, 2, 0, CFG_LEN, TUSB_DESC_CONFIG_ATT_REMOTE_WAKEUP, 100),
    TUD_HID_DESCRIPTOR(0, 4, HID_ITF_PROTOCOL_KEYBOARD, sizeof(kbd_report_desc), 0x81, 8, 10),
    TUD_HID_DESCRIPTOR(1, 5, HID_ITF_PROTOCOL_MOUSE, sizeof(mouse_report_desc), 0x82, 8, 10),
};

static const tusb_desc_device_t dev_desc = {
    .bLength = sizeof(tusb_desc_device_t), .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0200, .bDeviceClass = 0, .bDeviceSubClass = 0, .bDeviceProtocol = 0,
    .bMaxPacketSize0 = CFG_TUD_ENDPOINT0_SIZE,
    .idVendor = 0x303A, .idProduct = 0x4002, .bcdDevice = 0x0100,
    .iManufacturer = 1, .iProduct = 2, .iSerialNumber = 3, .bNumConfigurations = 1,
};

static const char *str_desc[] = {
    (char[]){0x09, 0x04}, "botboard", "botboard HID bench", "BB0001", "Keyboard", "Mouse",
};

uint8_t const *tud_hid_descriptor_report_cb(uint8_t instance) {
    return instance == 0 ? kbd_report_desc : mouse_report_desc;
}
uint16_t tud_hid_get_report_cb(uint8_t i, uint8_t r, hid_report_type_t t, uint8_t *b, uint16_t l) { return 0; }
void tud_hid_set_report_cb(uint8_t i, uint8_t r, hid_report_type_t t, uint8_t const *b, uint16_t l) {}

static void release_all(void) {
    if (tud_hid_n_ready(0)) tud_hid_n_keyboard_report(0, 0, 0, NULL);
    if (tud_hid_n_ready(1)) tud_hid_n_mouse_report(1, 0, 0, 0, 0, 0, 0);
}

// US layout, printable ASCII only (0x20-0x7e); matches the server's type_text validation.
static bool ascii_to_hid(char c, uint8_t *key, uint8_t *shift) {
    *shift = 0;
    if (c >= 'a' && c <= 'z') { *key = HID_KEY_A + (c - 'a'); return true; }
    if (c >= 'A' && c <= 'Z') { *key = HID_KEY_A + (c - 'A'); *shift = 1; return true; }
    if (c >= '1' && c <= '9') { *key = HID_KEY_1 + (c - '1'); return true; }
    switch (c) {
        case ' ': *key = HID_KEY_SPACE; return true;
        case '0': *key = HID_KEY_0; return true;
        case '!': *key = HID_KEY_1; *shift = 1; return true;
        case '@': *key = HID_KEY_2; *shift = 1; return true;
        case '#': *key = HID_KEY_3; *shift = 1; return true;
        case '$': *key = HID_KEY_4; *shift = 1; return true;
        case '%': *key = HID_KEY_5; *shift = 1; return true;
        case '^': *key = HID_KEY_6; *shift = 1; return true;
        case '&': *key = HID_KEY_7; *shift = 1; return true;
        case '*': *key = HID_KEY_8; *shift = 1; return true;
        case '(': *key = HID_KEY_9; *shift = 1; return true;
        case ')': *key = HID_KEY_0; *shift = 1; return true;
        case '-': *key = HID_KEY_MINUS; return true;
        case '_': *key = HID_KEY_MINUS; *shift = 1; return true;
        case '=': *key = HID_KEY_EQUAL; return true;
        case '+': *key = HID_KEY_EQUAL; *shift = 1; return true;
        case '[': *key = HID_KEY_BRACKET_LEFT; return true;
        case '{': *key = HID_KEY_BRACKET_LEFT; *shift = 1; return true;
        case ']': *key = HID_KEY_BRACKET_RIGHT; return true;
        case '}': *key = HID_KEY_BRACKET_RIGHT; *shift = 1; return true;
        case '\\': *key = HID_KEY_BACKSLASH; return true;
        case '|': *key = HID_KEY_BACKSLASH; *shift = 1; return true;
        case ';': *key = HID_KEY_SEMICOLON; return true;
        case ':': *key = HID_KEY_SEMICOLON; *shift = 1; return true;
        case '\'': *key = HID_KEY_APOSTROPHE; return true;
        case '"': *key = HID_KEY_APOSTROPHE; *shift = 1; return true;
        case '`': *key = HID_KEY_GRAVE; return true;
        case '~': *key = HID_KEY_GRAVE; *shift = 1; return true;
        case ',': *key = HID_KEY_COMMA; return true;
        case '<': *key = HID_KEY_COMMA; *shift = 1; return true;
        case '.': *key = HID_KEY_PERIOD; return true;
        case '>': *key = HID_KEY_PERIOD; *shift = 1; return true;
        case '/': *key = HID_KEY_SLASH; return true;
        case '?': *key = HID_KEY_SLASH; *shift = 1; return true;
        default: return false;
    }
}
// Named non-printable keys for press_key (beyond plain ASCII chars).
static bool named_to_hid(const char *name, uint8_t *key) {
    static const struct { const char *n; uint8_t k; } T[] = {
        {"enter", HID_KEY_ENTER}, {"tab", HID_KEY_TAB}, {"esc", HID_KEY_ESCAPE},
        {"backspace", HID_KEY_BACKSPACE}, {"delete", HID_KEY_DELETE},
        {"up", HID_KEY_ARROW_UP}, {"down", HID_KEY_ARROW_DOWN}, {"left", HID_KEY_ARROW_LEFT}, {"right", HID_KEY_ARROW_RIGHT},
    };
    for (size_t i = 0; i < sizeof(T) / sizeof(T[0]); i++)
        if (!strcmp(name, T[i].n)) { *key = T[i].k; return true; }
    return false;
}
static int8_t clamp_i8(double v) { return v < -127 ? -127 : v > 127 ? 127 : (int8_t)v; }

// Bounded wait for a HID host: no native cable (or no real computer on the other end) must never
// hang this task forever, since that would also stall processing of every later cloud command.
#define HID_READY_TIMEOUT_MS 300
#define TAP_DELAY_MIN_MS 5
#define TAP_DELAY_MAX_MS 200
#define TAP_DELAY_DEFAULT_MS 40 // conservative default; verified reliable on real hardware
static int tap_delay_ms = TAP_DELAY_DEFAULT_MS; // adjustable at runtime via the set_speed action; resets on reboot

static bool tap(uint8_t mod, uint8_t key) {
    uint8_t k[6] = {key};
    for (int waited = 0; !tud_hid_n_ready(0); waited++) {
        if (waited >= HID_READY_TIMEOUT_MS) return false;
        vTaskDelay(1);
    }
    tud_hid_n_keyboard_report(0, 0, mod, k);
    vTaskDelay(pdMS_TO_TICKS(tap_delay_ms));
    release_all();
    vTaskDelay(pdMS_TO_TICKS(tap_delay_ms));
    return true;
}

// Win+R, wait for the Run box, type US-ASCII text, Enter. Returns false (and stops) if no HID
// host ever showed up, rather than hanging mid-sequence.
static bool win_run(const char *text) {
    if (!text || !tap(KEYBOARD_MODIFIER_LEFTGUI, HID_KEY_R)) return false;
    vTaskDelay(pdMS_TO_TICKS(500));
    for (const char *p = text; *p; p++) {
        uint8_t key, shift;
        if (ascii_to_hid(*p, &key, &shift) && !tap(shift ? KEYBOARD_MODIFIER_LEFTSHIFT : 0, key)) return false;
    }
    return tap(0, HID_KEY_ENTER);
}
static bool open_notepad(void) { return win_run("notepad"); }

// ---------- JSON output ----------
static void emit(cJSON *o) {
    char *s = cJSON_PrintUnformatted(o);
    if (s) { printf("%s\n", s); fflush(stdout); free(s); }
    cJSON_Delete(o);
}
static void emit_err(const char *msg) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "err", msg);
    emit(o);
}
static void emit_wifi(const char *state, int n) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "wifi", state);
    if (n) cJSON_AddNumberToObject(o, "n", n);
    emit(o);
}

// ---------- NVS ----------
static char dev_id[24], saved_ssid[33], saved_pass[65], dev_token[130];
static char try_ssid[33], try_pass[65];

static void nvs_get(const char *k, char *out, size_t n) {
    nvs_handle_t h;
    out[0] = 0;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) != ESP_OK) return;
    size_t l = n;
    if (nvs_get_str(h, k, out, &l) != ESP_OK) out[0] = 0;
    nvs_close(h);
}
static void nvs_put(const char *k, const char *v) {
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_str(h, k, v);
    nvs_commit(h);
    nvs_close(h);
}

// ---------- Cloud command link ----------
static esp_websocket_client_handle_t ws_client;
static bool ws_connected;
static int ws_retries;
static esp_timer_handle_t ws_retry_timer, ws_keepalive_timer;
static void ws_connect(void);
static void ws_send_state(void);
static void ws_retry_cb(void *arg) { ws_connect(); }
// Explicit app-level keepalive: don't trust the library's own ping to detect a connection that
// died between nginx and this process (e.g. after a server restart) without a FIN ever reaching us.
static void ws_keepalive_cb(void *arg) { if (ws_connected) ws_send_state(); }

static void ws_send_json(cJSON *o) {
    char *s = cJSON_PrintUnformatted(o);
    if (s) { esp_websocket_client_send_text(ws_client, s, strlen(s), portMAX_DELAY); free(s); }
    cJSON_Delete(o);
}
static void ws_send_state(void) {
    if (!ws_connected) return;
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "type", "state");
    cJSON_AddBoolToObject(o, "armed", armed);
    cJSON_AddStringToObject(o, "link", "wifi"); // the only link this board has; future-proofs the field
    wifi_ap_record_t ap;
    if (esp_wifi_sta_get_ap_info(&ap) == ESP_OK) {
        cJSON_AddStringToObject(o, "ssid", (char *)ap.ssid);
        cJSON_AddNumberToObject(o, "rssi", ap.rssi);
    }
    ws_send_json(o);
}
static void set_armed(bool v) {
    armed = v;
    if (!v) release_all();
    ws_send_state();
}
static void ws_send_ack(const char *commandId, const char *state) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "type", "ack");
    cJSON_AddStringToObject(o, "commandId", commandId);
    cJSON_AddStringToObject(o, "state", state);
    ws_send_json(o);
}

// Runs a command the server already gated on armed/seq/expiry; still checked here in case local
// state is momentarily stale (e.g. right after a reconnect), and release_all always runs.
static void run_command(cJSON *c) {
    const char *commandId = cJSON_GetStringValue(cJSON_GetObjectItem(c, "commandId"));
    const char *action = cJSON_GetStringValue(cJSON_GetObjectItem(c, "action"));
    cJSON *args = cJSON_GetObjectItem(c, "args");
    if (!commandId || !action) return;
    if (!strcmp(action, "set_speed")) { // a config knob, not an input action: allowed regardless of armed state
        double ms = cJSON_GetNumberValue(cJSON_GetObjectItem(args, "ms"));
        bool ok = ms >= TAP_DELAY_MIN_MS && ms <= TAP_DELAY_MAX_MS;
        if (ok) tap_delay_ms = (int)ms;
        ws_send_ack(commandId, ok ? "hid_sent" : "rejected");
        return;
    }
    if (!armed && strcmp(action, "release_all") != 0) { ws_send_ack(commandId, "rejected"); return; }

    if (!strcmp(action, "release_all")) { release_all(); ws_send_ack(commandId, "hid_sent"); return; }
    if (!strcmp(action, "open_notepad")) { ws_send_ack(commandId, open_notepad() ? "hid_sent" : "rejected"); return; }
    if (!strcmp(action, "run")) {
        const char *text = cJSON_GetStringValue(cJSON_GetObjectItem(args, "text"));
        ws_send_ack(commandId, win_run(text) ? "hid_sent" : "rejected");
        return;
    }
    if (!strcmp(action, "type_text")) {
        const char *text = cJSON_GetStringValue(cJSON_GetObjectItem(args, "text"));
        bool ok = text != NULL;
        for (const char *p = text; ok && *p; p++) {
            uint8_t key, shift;
            if (ascii_to_hid(*p, &key, &shift) && !tap(shift ? KEYBOARD_MODIFIER_LEFTSHIFT : 0, key)) ok = false; // no HID host: stop, don't hang
        }
        ws_send_ack(commandId, ok ? "hid_sent" : "rejected");
    } else if (!strcmp(action, "press_key")) {
        const char *keyName = cJSON_GetStringValue(cJSON_GetObjectItem(args, "key"));
        uint8_t key, shift = 0;
        bool ok = keyName && (named_to_hid(keyName, &key) || (strlen(keyName) == 1 && ascii_to_hid(keyName[0], &key, &shift)));
        if (ok) ok = tap(shift ? KEYBOARD_MODIFIER_LEFTSHIFT : 0, key);
        ws_send_ack(commandId, ok ? "hid_sent" : "rejected");
    } else if (!strcmp(action, "move_mouse")) {
        int8_t dx = clamp_i8(cJSON_GetNumberValue(cJSON_GetObjectItem(args, "dx")));
        int8_t dy = clamp_i8(cJSON_GetNumberValue(cJSON_GetObjectItem(args, "dy")));
        if (tud_hid_n_ready(1)) tud_hid_n_mouse_report(1, 0, 0, dx, dy, 0, 0);
        ws_send_ack(commandId, "hid_sent");
    } else if (!strcmp(action, "click_mouse")) {
        const char *btn = cJSON_GetStringValue(cJSON_GetObjectItem(args, "button"));
        uint8_t b = !btn || !strcmp(btn, "left") ? MOUSE_BUTTON_LEFT : !strcmp(btn, "right") ? MOUSE_BUTTON_RIGHT : MOUSE_BUTTON_MIDDLE;
        if (tud_hid_n_ready(1)) { tud_hid_n_mouse_report(1, 0, b, 0, 0, 0, 0); vTaskDelay(pdMS_TO_TICKS(40)); tud_hid_n_mouse_report(1, 0, 0, 0, 0, 0, 0); }
        ws_send_ack(commandId, "hid_sent");
    } else if (!strcmp(action, "scroll_mouse")) {
        int8_t dy = clamp_i8(cJSON_GetNumberValue(cJSON_GetObjectItem(args, "dy")));
        if (tud_hid_n_ready(1)) tud_hid_n_mouse_report(1, 0, 0, 0, 0, dy, 0);
        ws_send_ack(commandId, "hid_sent");
    } else ws_send_ack(commandId, "rejected");
}

static void ws_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    esp_websocket_event_data_t *d = data;
    if (id == WEBSOCKET_EVENT_CONNECTED) {
        ws_connected = true;
        ws_retries = 0;
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "type", "hello");
        cJSON_AddStringToObject(o, "deviceId", dev_id);
        cJSON_AddStringToObject(o, "token", dev_token);
        ws_send_json(o);
        ws_send_state();
        esp_timer_start_periodic(ws_keepalive_timer, 20ULL * 1000000ULL);
        emit_wifi("cloud_connected", 0);
    } else if (id == WEBSOCKET_EVENT_DISCONNECTED || id == WEBSOCKET_EVENT_ERROR) {
        // fail safe: losing the cloud link releases held input, same as a local disarm
        if (!ws_connected && !ws_client) return; // already handled (e.g. duplicate ERROR+DISCONNECTED)
        esp_timer_stop(ws_keepalive_timer);
        ws_connected = false;
        armed = false;
        release_all();
        emit_wifi("cloud_disconnected", 0);
        // drive reconnection explicitly (bounded backoff 1,2,4,8,16,30s) rather than trust the
        // library's own retry, which was observed to go silent after a disconnect on this setup.
        if (ws_client) { esp_websocket_client_destroy(ws_client); ws_client = NULL; }
        int s = ws_retries < 5 ? (1 << ws_retries) : 30;
        ws_retries++;
        esp_timer_start_once(ws_retry_timer, (uint64_t)s * 1000000ULL);
    } else if (id == WEBSOCKET_EVENT_DATA && d->op_code == 0x01 /* text */ && d->data_len > 0) {
        cJSON *j = cJSON_ParseWithLength(d->data_ptr, d->data_len);
        if (j) {
            const char *type = cJSON_GetStringValue(cJSON_GetObjectItem(j, "type"));
            if (type && !strcmp(type, "command")) run_command(j);
            cJSON_Delete(j);
        }
    }
}

static void ws_connect(void) {
    if (ws_client || !dev_token[0]) return;
    if (!ws_retry_timer) {
        const esp_timer_create_args_t ta = {.callback = ws_retry_cb, .name = "ws_retry"};
        ESP_ERROR_CHECK(esp_timer_create(&ta, &ws_retry_timer));
        const esp_timer_create_args_t ka = {.callback = ws_keepalive_cb, .name = "ws_keepalive"};
        ESP_ERROR_CHECK(esp_timer_create(&ka, &ws_keepalive_timer));
    }
    esp_websocket_client_config_t cfg = {
        .uri = SERVER_WS_URL,
        .crt_bundle_attach = esp_crt_bundle_attach, // verify the public CA chain, like any HTTPS client
        .disable_auto_reconnect = true, // we drive reconnection ourselves, with bounded backoff and logging
        .network_timeout_ms = 10000,
        .buffer_size = 16384, // a 4000-char text field, JSON-escaped worst case, plus envelope overhead
    };
    ws_client = esp_websocket_client_init(&cfg);
    esp_websocket_register_events(ws_client, WEBSOCKET_EVENT_ANY, ws_event, NULL);
    esp_websocket_client_start(ws_client);
}

// ---------- Wi-Fi ----------
static bool provisioning, got_ip;
static int retries;
static esp_timer_handle_t retry_timer;

static void retry_cb(void *arg) { esp_wifi_connect(); }

static void wifi_cfg(const char *ssid, const char *pass) {
    wifi_config_t c = {0};
    strlcpy((char *)c.sta.ssid, ssid, sizeof c.sta.ssid);
    strlcpy((char *)c.sta.password, pass, sizeof c.sta.password);
    c.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK; // WPA2/WPA3 Personal only
    c.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    esp_wifi_set_config(WIFI_IF_STA, &c);
}
static void wifi_use(const char *ssid, const char *pass) {
    esp_timer_stop(retry_timer);
    wifi_cfg(ssid, pass);
    esp_wifi_disconnect();
    esp_wifi_connect();
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (base == WIFI_EVENT) {
        if (id == WIFI_EVENT_STA_START && saved_ssid[0]) esp_wifi_connect();
        else if (id == WIFI_EVENT_STA_CONNECTED) emit_wifi("associated", 0);
        else if (id == WIFI_EVENT_STA_DISCONNECTED) {
            got_ip = false;
            if (ws_client) { esp_websocket_client_destroy(ws_client); ws_client = NULL; }
            ws_connected = false;
            armed = false;
            release_all();
            int reason = ((wifi_event_sta_disconnected_t *)data)->reason;
            if (reason == WIFI_REASON_ASSOC_LEAVE) return; // our own disconnect
            if (provisioning) {
                if (++retries < 3) esp_wifi_connect();
                else { // keep the previous working network if the new one fails
                    provisioning = false;
                    retries = 0;
                    emit_wifi("fail", reason);
                    if (saved_ssid[0]) wifi_use(saved_ssid, saved_pass);
                }
            } else if (saved_ssid[0]) { // bounded backoff: 1,2,4,8,16,30 s
                int s = retries < 5 ? (1 << retries) : 30;
                retries++;
                esp_timer_start_once(retry_timer, (uint64_t)s * 1000000ULL);
            }
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        got_ip = true;
        retries = 0;
        if (provisioning) { // commit only after real connectivity
            provisioning = false;
            strlcpy(saved_ssid, try_ssid, sizeof saved_ssid);
            strlcpy(saved_pass, try_pass, sizeof saved_pass);
            nvs_put("ssid", saved_ssid);
            nvs_put("pass", saved_pass);
        }
        ip_event_got_ip_t *e = data;
        char ip[16];
        snprintf(ip, sizeof ip, IPSTR, IP2STR(&e->ip_info.ip));
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "wifi", "ip");
        cJSON_AddStringToObject(o, "ip", ip);
        emit(o);
        ws_connect(); // cloud is the primary connection once Wi-Fi and a token are in place
    }
}

static void wifi_start(void) {
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        e = nvs_flash_init();
    }
    ESP_ERROR_CHECK(e);
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(dev_id, sizeof dev_id, "board-%02x%02x%02x%02x%02x%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    nvs_get("ssid", saved_ssid, sizeof saved_ssid);
    nvs_get("pass", saved_pass, sizeof saved_pass);
    nvs_get("token", dev_token, sizeof dev_token);

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));
    const esp_timer_create_args_t ta = {.callback = retry_cb, .name = "wifi_retry"};
    ESP_ERROR_CHECK(esp_timer_create(&ta, &retry_timer));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    if (saved_ssid[0]) wifi_cfg(saved_ssid, saved_pass);
    ESP_ERROR_CHECK(esp_wifi_start());
}

static void do_scan(void) {
    wifi_scan_config_t sc = {0};
    if (esp_wifi_scan_start(&sc, true) != ESP_OK) { emit_err("scan failed, try again"); return; }
    uint16_t n = 20;
    wifi_ap_record_t recs[20];
    if (esp_wifi_scan_get_ap_records(&n, recs) != ESP_OK) { emit_err("scan failed, try again"); return; }
    cJSON *o = cJSON_CreateObject();
    cJSON *arr = cJSON_AddArrayToObject(o, "scan");
    for (int i = 0; i < n; i++) {
        if (!recs[i].ssid[0]) continue; // hidden networks: enter the name manually
        cJSON *e = cJSON_CreateObject();
        cJSON_AddStringToObject(e, "s", (char *)recs[i].ssid);
        cJSON_AddNumberToObject(e, "r", recs[i].rssi);
        cJSON_AddNumberToObject(e, "a", recs[i].authmode);
        cJSON_AddItemToArray(arr, e);
    }
    emit(o);
}

static void handle_json(const char *line) {
    cJSON *j = cJSON_Parse(line);
    if (!j) { emit_err("bad json"); return; }
    const char *cmd = cJSON_GetStringValue(cJSON_GetObjectItem(j, "cmd"));
    if (!cmd) emit_err("missing cmd");
    else if (!strcmp(cmd, "info")) {
        cJSON *o = cJSON_CreateObject(), *i = cJSON_AddObjectToObject(o, "info");
        cJSON_AddStringToObject(i, "id", dev_id);
        cJSON_AddBoolToObject(i, "armed", armed);
        cJSON_AddStringToObject(i, "ssid", saved_ssid);
        cJSON_AddBoolToObject(i, "online", got_ip);
        cJSON_AddBoolToObject(i, "token", dev_token[0] != 0);
        cJSON_AddBoolToObject(i, "cloud", ws_connected);
        emit(o);
    } else if (!strcmp(cmd, "scan")) do_scan();
    else if (!strcmp(cmd, "wifi")) {
        const char *ssid = cJSON_GetStringValue(cJSON_GetObjectItem(j, "ssid"));
        const char *pass = cJSON_GetStringValue(cJSON_GetObjectItem(j, "pass"));
        if (!ssid || !pass || !ssid[0] || strlen(ssid) > 32 || strlen(pass) < 8 || strlen(pass) > 63)
            emit_err("ssid 1-32 chars and password 8-63 chars required");
        else {
            strlcpy(try_ssid, ssid, sizeof try_ssid);
            strlcpy(try_pass, pass, sizeof try_pass);
            provisioning = true;
            retries = 0;
            emit_wifi("connecting", 0);
            wifi_use(try_ssid, try_pass);
        }
    } else if (!strcmp(cmd, "token")) {
        const char *v = cJSON_GetStringValue(cJSON_GetObjectItem(j, "value"));
        if (!v || strlen(v) < 24 || strlen(v) >= sizeof dev_token) emit_err("token must be 24-129 chars");
        else {
            strlcpy(dev_token, v, sizeof dev_token);
            nvs_put("token", dev_token);
            if (got_ip) ws_connect();
            cJSON *o = cJSON_CreateObject();
            cJSON_AddStringToObject(o, "ok", "token");
            emit(o);
        }
    } else emit_err("unknown cmd");
    cJSON_Delete(j);
}

// ---------- console ----------
static void console_task(void *arg) {
    char line[384];
    size_t len = 0;
    bool json = false, skip = false;
    for (;;) {
        int c = fgetc(stdin);
        if (c == EOF) { vTaskDelay(pdMS_TO_TICKS(20)); continue; }
        if (skip) { if (c == '\n') skip = false; continue; } // discard the rest of an oversized line
        if (json) {
            if (c == '\n' || c == '\r') { line[len] = 0; json = false; handle_json(line); }
            else if (len < sizeof line - 1) line[len++] = (char)c;
            else { json = false; skip = true; emit_err("line too long"); }
            continue;
        }
        if (c == '{') { json = true; len = 0; line[len++] = '{'; continue; }
        if (c == 'd') { set_armed(false); ESP_LOGW(TAG, "disarmed"); }
        else if (c == 'a') { set_armed(true); ESP_LOGW(TAG, "ARMED"); }
        else if (!armed) { /* bench letters ignored while disarmed */ }
        else if (c == 'x') tap(0, HID_KEY_X);
        else if (c == 'n') open_notepad();
        else if (c == 'm') { if (tud_hid_n_ready(1)) tud_hid_n_mouse_report(1, 0, 0, 10, 0, 0, 0); }
    }
}

void app_main(void) {
    tinyusb_config_t cfg = {
        .device_descriptor = &dev_desc,
        .string_descriptor = str_desc,
        .string_descriptor_count = sizeof(str_desc) / sizeof(str_desc[0]),
        .external_phy = false,
        .configuration_descriptor = cfg_desc,
    };
    ESP_ERROR_CHECK(tinyusb_driver_install(&cfg));
    wifi_start();
    ESP_LOGI(TAG, "%s up, DISARMED, wifi %s", dev_id, saved_ssid[0] ? "saved" : "not set");
    xTaskCreate(console_task, "console", 8192, NULL, 5, NULL);
}
