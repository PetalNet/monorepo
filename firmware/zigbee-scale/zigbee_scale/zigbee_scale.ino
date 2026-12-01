#if !defined(ZIGBEE_MODE_ED) || !ARDUINO_USB_CDC_ON_BOOT || !defined(ARDUINO_XIAO_ESP32C6)
#error "Use the XIAO ESP32-C6, Zigbee ED, Zigbee partition and USB CDC (D6 is HX711 clock, not UART TX)."
#endif
#include "WeightEndpoint.h"
#include "SettledWeight.h"
#include <driver/gpio.h>
#include <driver/rtc_io.h>
#include <esp_sleep.h>

constexpr auto clockPin = gpio_num_t(D6);
constexpr uint32_t pollSeconds = 5;
RTC_DATA_ATTR bool consumed = false, timerOnly = false;
RTC_DATA_ATTR unsigned falseWakes = 0;
RTC_DATA_ATTR float lastLb = NAN;
RTC_DATA_ATTR bool pendingWeight = false;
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
  uint32_t start = millis();
  const char *ended = "VS low";
  while (millis() - start < 90000) {
    if (!screenHigh()) {
      if (qualifiedLevel(false)) break;
      continue;
    }
    if (!digitalRead(D4)) {
      uint32_t now = millis();
      int32_t raw = readCounts();
      if (Serial) Serial.printf("Sample: t_ms=%lu raw=%ld tare=%.0f\n", (unsigned long)(now-start), (long)raw, window.tare);
      if (now - start >= 600 && window.push(now, raw)) {
        ended = "step-off";
        break;
      }
    }
    delay(2);
  }
  float lb = window.pounds();
  if (!isfinite(lb) || millis() - start >= 90000) return NAN;
  float kg = roundf(lb * 4.5359237f) / 10;
  Serial.printf("Step-off: end=%s window=%lu..%lu ms end_ms=%lu counts=%.0f tare=%.0f weight=%.1f kg (%.1f lb)\n",
                ended, (unsigned long)(window.stableFrom-start), (unsigned long)(window.stableAt-start),
                (unsigned long)(millis()-start), window.stableRaw, window.tare, kg, lb);
  return roundf(lb * 10) / 10;
}

void radioSession(bool service) {
  static WeightEndpoint weight(10, "Weight", 40, 0.1f); // BACnet pounds-mass.
  analogSetPinAttenuation(D0, ADC_11db);
  analogReadMilliVolts(D0); // Discard the first conversion after changing channels.
  uint32_t mv = 0;
  for (int i = 0; i < 16; ++i) { delay(2); mv += analogReadMilliVolts(D0); }
  float volts = mv / 8000.f; // 16 midpoint samples, 1:1 divider.
  static bool attempted = false;
  if (!attempted) {
    attempted = true;
    weight.seedBattery(volts);
    weight.seed(lastLb);
    Zigbee.addEndpoint(&weight);
    // The parent must send rejoin replies directly during this awake radio session.
    Zigbee.setRxOnWhenIdle(true);
    Zigbee.setTimeout(pdMS_TO_TICKS(30000));
    esp_zb_cfg_t cfg = ZIGBEE_DEFAULT_ED_CONFIG();
    bool started = Zigbee.begin(&cfg);
    Serial.printf("Radio: initialized=%d started=%d connected=%d\n", Zigbee.initialized(), started, Zigbee.connected());
  }
  if (!Zigbee.initialized()) return;
  bool hosted = usbHost();
  uint32_t start = millis();
  while (!Zigbee.connected() && millis() - start < (service ? 120000u : 15000u)) {
    if (hosted && !pendingWeight && (!usbHost() || (service && !consumed && qualifiedLevel(true)))) break;
    delay(50);
  }
  if (!Zigbee.connected()) { Serial.println("No coordinator; no report"); return; }
  if (service) {
    uint32_t joined = millis();
    while (millis() - joined < 20000 && (!hosted || usbHost())) delay(50);
  }
  weight.seedBattery(volts);
  weight.seed(lastLb);
  if (pendingWeight) {
    bool ok = weight.report(ESP_ZB_ZCL_CLUSTER_ID_ANALOG_INPUT, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_PRESENT_VALUE_ID);
    Serial.printf("Weight %.1f lb: queue %s\n", lastLb, ok ? "ok" : "failed");
    if (ok) pendingWeight = false;
  }
  bool ok = weight.report(ESP_ZB_ZCL_CLUSTER_ID_POWER_CONFIG, ESP_ZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID);
  Serial.printf("Battery %.2f V: queue %s\n", volts, ok ? "ok" : "failed");
  delay(2000);
}

void screenCycle(bool on, bool service, const char *source) {
  float lb = NAN;
  if (on && !consumed) {
    consumed = true;
    lb = weigh();
    digitalWrite(D6, HIGH);
    Serial.printf("Screen on: wake=%s falseWakes=%u timerOnly=%d deepSleeps=%u\n",
                  source, falseWakes, timerOnly, deepSleeps);
    if (isfinite(lb)) {
      lastLb = lb;
      pendingWeight = true;
      Serial.printf("Weight %.1f lb locally\n", lb);
    }
    else Serial.println("No settled weight");
  }
  if (!on) consumed = false;
  if (service || (on && pendingWeight)) radioSession(service);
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
  uint32_t lastRetry = start;
  bool sawHost = false;
  for (;;) {
    bool hosted = usbHost();
    if (!hosted && (sawHost || millis() - start >= 10000u)) break;
    if (hosted && !sawHost) {
      sawHost = true;
      Serial.printf("USB host awake; deepSleeps=%u\n", deepSleeps);
    }
    if (qualifiedLevel(!consumed)) screenCycle(!consumed, false, hosted ? "USB" : "awake");
    if (pendingWeight && Zigbee.connected() && millis() - lastRetry >= 5000) {
      radioSession(false);
      lastRetry = millis();
    }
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
