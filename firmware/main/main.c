// Bench test: USB keyboard + mouse, DISARMED at boot. Control over the UART console (COM6):
//   a = arm, d = disarm (releases all), x = type 'x' once, m = nudge mouse right 10px, n = Win+R notepad
#include <stdio.h>
#include <stdbool.h>
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "tinyusb.h"
#include "class/hid/hid_device.h"

static const char *TAG = "botboard";
static volatile bool armed = false; // boots disarmed; no input leaves the board until 'a'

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

static void tap(uint8_t mod, uint8_t key) {
    uint8_t k[6] = {key};
    while (!tud_hid_n_ready(0)) vTaskDelay(1);
    tud_hid_n_keyboard_report(0, 0, mod, k);
    vTaskDelay(pdMS_TO_TICKS(40));
    release_all();
    vTaskDelay(pdMS_TO_TICKS(40));
}

// Win+R, wait for the Run box, type "notepad", Enter
static void open_notepad(void) {
    static const uint8_t word[] = {HID_KEY_N, HID_KEY_O, HID_KEY_T, HID_KEY_E, HID_KEY_P, HID_KEY_A, HID_KEY_D};
    tap(KEYBOARD_MODIFIER_LEFTGUI, HID_KEY_R);
    vTaskDelay(pdMS_TO_TICKS(500));
    for (size_t i = 0; i < sizeof(word); i++) tap(0, word[i]);
    tap(0, HID_KEY_ENTER);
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
    ESP_LOGI(TAG, "USB HID up, DISARMED. a=arm d=disarm x=type x m=mouse");

    for (;;) {
        int c = fgetc(stdin);
        if (c == EOF) { vTaskDelay(pdMS_TO_TICKS(20)); continue; }
        if (c == 'd') { armed = false; release_all(); ESP_LOGW(TAG, "disarmed"); }
        else if (c == 'a') { armed = true; ESP_LOGW(TAG, "ARMED"); }
        else if (!armed) { ESP_LOGW(TAG, "ignored '%c': disarmed", c); }
        else if (c == 'x') {
            uint8_t k[6] = {HID_KEY_X};
            if (tud_hid_n_ready(0)) tud_hid_n_keyboard_report(0, 0, 0, k);
            vTaskDelay(pdMS_TO_TICKS(30));
            release_all();
        } else if (c == 'n') {
            open_notepad();
        } else if (c == 'm') {
            if (tud_hid_n_ready(1)) tud_hid_n_mouse_report(1, 0, 0, 10, 0, 0, 0);
        }
    }
}
