#include <Zigbee.h>

// ZBOSS 1.x exposes the TCLK-authenticated fallback below its ESP wrapper.
extern "C" void zb_bdb_initiate_tc_rejoin(uint8_t buffer);
extern "C" void __real_esp_zb_app_signal_handler(esp_zb_app_signal_t *signal);

static void retry(uint8_t trustCenter) {
  if (trustCenter) zb_bdb_initiate_tc_rejoin(0);
  else esp_zb_bdb_start_top_level_commissioning(ESP_ZB_BDB_MODE_INITIALIZATION);
}

extern "C" void __wrap_esp_zb_app_signal_handler(esp_zb_app_signal_t *s) {
  static unsigned failures = 0;
  auto signal = *s->p_app_signal;
  if (signal == ESP_ZB_BDB_SIGNAL_DEVICE_REBOOT || signal == ESP_ZB_BDB_SIGNAL_TC_REJOIN_DONE) {
    Serial.printf("Radio: %s %s channel=%u\n", esp_zb_zdo_signal_to_string(esp_zb_app_signal_type_t(signal)),
                  esp_err_to_name(s->esp_err_status), esp_zb_get_current_channel());
    if (s->esp_err_status != ESP_OK && !esp_zb_bdb_is_factory_new()) {
      if (failures < 5) ++failures;
      // Keep the default policy: no trust-center rejoin without a unique TCLK.
      esp_zb_scheduler_alarm(retry, failures == 3, 1000u << failures);
      return; // Arduino would also schedule initialization in 500 ms.
    }
    failures = 0;
    if (signal == ESP_ZB_BDB_SIGNAL_TC_REJOIN_DONE && s->esp_err_status == ESP_OK) {
      // Arduino 3.3.12 handles saved-network startup but not the TC completion signal.
      uint32_t reboot = ESP_ZB_BDB_SIGNAL_DEVICE_REBOOT;
      esp_zb_app_signal_t completion{&reboot, ESP_OK};
      __real_esp_zb_app_signal_handler(&completion);
      return;
    }
  }
  __real_esp_zb_app_signal_handler(s);
}
