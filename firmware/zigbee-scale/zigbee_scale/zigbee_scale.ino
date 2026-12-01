#if !defined(ZIGBEE_MODE_ED) || !ARDUINO_USB_CDC_ON_BOOT || !defined(ARDUINO_XIAO_ESP32C6)
#error "Use the XIAO ESP32-C6, Zigbee ED, Zigbee partition and USB CDC (D6 is HX711 clock, not UART TX)."
#endif
#include "WeightEndpoint.h"
#include "SettledWeight.h"
#include <driver/gpio.h>
#include <driver/rtc_io.h>
#include <esp_sleep.h>

constexpr auto clockPin = gpio_num_t(D6);
constexpr int emptyCounts = 110900; // Empty platform with stock excitation ON.
constexpr float countsPerLb = 10025; // 2026-11-30 stock LCD comparison: 1.02246× indicated weight, same tare.
constexpr uint32_t pollSeconds = 5;
RTC_DATA_ATTR bool consumed = false, timerOnly = false;
RTC_DATA_ATTR unsigned falseWakes = 0;
RTC_DATA_ATTR float lastKg = NAN;
RTC_DATA_ATTR unsigned deepSleeps = 0;

bool usbHost() {
  static bool seen = false;
  static uint32_t lastFrame = 0;
  if (Serial.isPlugged()) { seen = true; lastFrame = millis(); }
  return seen && millis() - lastFrame < 250; // Ignore brief SOF gaps, even with the port closed.
}

bool screenHigh() { return analogReadMilliVolts(D1) >= 1350; }

bool qualifiedLevel(bool high) {
  uint32_t start = millis();
  do {
    if (screenHigh() != high) return false;
    delay(1);
  } while (millis() - start < 50);
  return screenHigh() == high;
}

int32_t readCounts() {
  uint32_t bits = 0;
  // A preemption with SCK high for >60 us would power the ADC down mid-word.
  static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
  portENTER_CRITICAL(&mux);
  for (int i = 0; i < 25; ++i) {
    gpio_set_level(clockPin, 1);
    delayMicroseconds(1);
    if (i < 24) bits = (bits << 1) | gpio_get_level(gpio_num_t(D4));
    gpio_set_level(clockPin, 0);
    delayMicroseconds(1);
  }
  portEXIT_CRITICAL(&mux);
  return int32_t(bits ^ 0x800000u) - 0x800000;
}

float weigh() {
  pinMode(D4, INPUT);
  digitalWrite(D6, LOW);
  SettledWeight window;
  uint32_t start = millis(), lastSample = start;
  while (millis() - start < 18000 && screenHigh()) {
    if (!digitalRead(D4)) {
      uint32_t now = millis();
      if (now - lastSample > 250) window = {};
      lastSample = now;
      int32_t raw = readCounts();
      if (now - start >= 600) {
        float kg = window.push((raw - emptyCounts) / countsPerLb * 0.45359237f);
        if (isfinite(kg)) return kg;
      }
    }
    delay(2);
  }
  return NAN;
}

void radioSession(bool service, float kg) {
  static WeightEndpoint weight(10, "Weight", 39, 0.1f);
  analogSetPinAttenuation(D0, ADC_11db);
  analogReadMilliVolts(D0); // Discard the first conversion after changing channels.
  uint32_t mv = 0;
  for (int i = 0; i < 16; ++i) { delay(2); mv += analogReadMilliVolts(D0); }
  float volts = mv / 8000.f; // 16 midpoint samples, 1:1 divider.
  static bool attempted = false;
  if (attempted && !Zigbee.started()) return;
  weight.seedBattery(volts);
  weight.seed(isfinite(kg) ? kg : lastKg);
  if (!attempted) {
    attempted = true;
    Zigbee.addEndpoint(&weight);
    Zigbee.setRxOnWhenIdle(false);
    Zigbee.setTimeout(10000);
    esp_zb_cfg_t cfg = ZIGBEE_DEFAULT_ED_CONFIG();
    cfg.nwk_cfg.zed_cfg.ed_timeout = ESP_ZB_ED_AGING_TIMEOUT_16384MIN;
    if (!Zigbee.begin(&cfg)) { Serial.println("Zigbee start failed"); return; }
  }
  bool hosted = usbHost();
  uint32_t start = millis();
  while (!Zigbee.connected() && millis() - start < (service ? 120000u : 15000u)) {
    if (hosted && !isfinite(kg) && (!usbHost() || (service && !consumed && qualifiedLevel(true)))) break;
    delay(50);
  }
  if (!Zigbee.connected()) { Serial.println("No coordinator; no report"); return; }
  if (service) {
    uint32_t joined = millis();
    while (millis() - joined < 20000 && (!hosted || usbHost())) delay(50);
  }
  if (isfinite(kg)) {
    bool ok = weight.report(ESP_ZB_ZCL_CLUSTER_ID_ANALOG_INPUT, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_PRESENT_VALUE_ID);
    Serial.printf("Weight %.1f kg: queue %s\n", kg, ok ? "ok" : "failed");
    if (ok) lastKg = kg;
  }
  bool ok = weight.report(ESP_ZB_ZCL_CLUSTER_ID_POWER_CONFIG, ESP_ZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID);
  Serial.printf("Battery %.2f V: queue %s\n", volts, ok ? "ok" : "failed");
  delay(2000);
}

void screenCycle(bool on, bool service, const char *source) {
  float kg = NAN;
  if (on && !consumed) {
    consumed = true;
    kg = weigh();
    digitalWrite(D6, HIGH);
    Serial.printf("Screen on: wake=%s falseWakes=%u timerOnly=%d deepSleeps=%u\n",
                  source, falseWakes, timerOnly, deepSleeps);
    if (isfinite(kg)) Serial.printf("Weight %.1f kg locally\n", kg);
    else Serial.println("No settled weight");
  }
  if (!on) consumed = false;
  if (service || isfinite(kg)) radioSession(service, kg);
  if (consumed && qualifiedLevel(false)) consumed = false;
}

void setup() {
  auto wake = esp_sleep_get_wakeup_cause();
  bool service = wake == ESP_SLEEP_WAKEUP_UNDEFINED;
  gpio_set_level(clockPin, 1);
  pinMode(D6, OUTPUT);
  digitalWrite(D6, HIGH);
  ESP_ERROR_CHECK(gpio_hold_dis(clockPin));
  if (!service) rtc_gpio_deinit(gpio_num_t(D1));
  analogSetPinAttenuation(D1, ADC_11db);
  Serial.begin(115200);
  bool on = consumed ? !qualifiedLevel(false) : qualifiedLevel(true);
  if (!consumed && !timerOnly) {
    if (wake == ESP_SLEEP_WAKEUP_EXT1 && !on && ++falseWakes >= 3) timerOnly = true;
    if (wake == ESP_SLEEP_WAKEUP_TIMER && on) timerOnly = true;
  }
  screenCycle(on, service, service ? "reset" : wake == ESP_SLEEP_WAKEUP_EXT1 ? "GPIO" : "timer");
  uint32_t start = millis();
  bool sawHost = false;
  for (;;) {
    bool hosted = usbHost();
    if (!hosted && (sawHost || millis() - start >= 10000u)) break;
    if (hosted && !sawHost) {
      sawHost = true;
      Serial.printf("USB host awake; deepSleeps=%u\n", deepSleeps);
    }
    if (qualifiedLevel(!consumed)) screenCycle(!consumed, false, hosted ? "USB" : "awake");
    delay(25);
  }
  ++deepSleeps;
  ESP_ERROR_CHECK(gpio_hold_en(clockPin));
  if (!consumed && !timerOnly) {
    ESP_ERROR_CHECK(esp_sleep_enable_ext1_wakeup_io(1ULL << D1, ESP_EXT1_WAKEUP_ANY_HIGH));
  }
  ESP_ERROR_CHECK(esp_sleep_enable_timer_wakeup(uint64_t(pollSeconds) * 1000000));
  Serial.flush();
  esp_deep_sleep_start();
}

void loop() {}
