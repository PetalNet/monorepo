#pragma once
#include <Zigbee.h>
#include <zcl/esp_zigbee_zcl_power_config.h>
#include <math.h>
#include "BatteryEstimate.h"

// Standard Analog Input server, deliberately WITHOUT optional application_type.
// ZHA otherwise prioritizes application_type over engineering_units (kg=39).
class WeightEndpoint : public ZigbeeEP {
public:
  WeightEndpoint(uint8_t ep, const char *description, uint16_t units, float resolution)
      : ZigbeeEP(ep) {
    _device_id = ESP_ZB_HA_SIMPLE_SENSOR_DEVICE_ID;
    _ep_config = {.endpoint = ep, .app_profile_id = ESP_ZB_AF_HA_PROFILE_ID,
                  .app_device_id = ESP_ZB_HA_SIMPLE_SENSOR_DEVICE_ID, .app_device_version = 0};
    _cluster_list = esp_zb_zcl_cluster_list_create();
    ESP_ERROR_CHECK(esp_zb_cluster_list_add_basic_cluster(
        _cluster_list, esp_zb_basic_cluster_create(nullptr), ESP_ZB_ZCL_CLUSTER_SERVER_ROLE));
    ESP_ERROR_CHECK(esp_zb_cluster_list_add_identify_cluster(
        _cluster_list, esp_zb_identify_cluster_create(nullptr), ESP_ZB_ZCL_CLUSTER_SERVER_ROLE));
    // SDK factory supplies mandatory attributes; application_type is optional and
    // is added separately by Arduino ZigbeeAnalog, which we deliberately bypass.
    auto *ai = esp_zb_analog_input_cluster_create(nullptr);
    float initial = NAN;
    char text[34]{};
    text[0] = min(size_t(32), strlen(description));
    memcpy(text + 1, description, text[0]);
    ESP_ERROR_CHECK(esp_zb_cluster_update_attr(ai, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_PRESENT_VALUE_ID, &initial));
    ESP_ERROR_CHECK(esp_zb_analog_input_cluster_add_attr(ai, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_DESCRIPTION_ID, text));
    ESP_ERROR_CHECK(esp_zb_analog_input_cluster_add_attr(ai, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_ENGINEERING_UNITS_ID, &units));
    ESP_ERROR_CHECK(esp_zb_analog_input_cluster_add_attr(ai, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_RESOLUTION_ID, &resolution));
    ESP_ERROR_CHECK(esp_zb_cluster_list_add_analog_input_cluster(_cluster_list, ai, ESP_ZB_ZCL_CLUSTER_SERVER_ROLE));
    setManufacturerAndModel("DIY", "ZigbeeScale");
    setPowerSource(ZB_POWER_SOURCE_BATTERY);
  }
  void seed(float value) {
    if (Zigbee.started()) {
      setClusterAttribute(ESP_ZB_ZCL_CLUSTER_ID_ANALOG_INPUT, ESP_ZB_ZCL_CLUSTER_SERVER_ROLE,
                          ESP_ZB_ZCL_ATTR_ANALOG_INPUT_PRESENT_VALUE_ID, &value);
      return;
    }
    auto *ai = esp_zb_cluster_list_get_cluster(_cluster_list, ESP_ZB_ZCL_CLUSTER_ID_ANALOG_INPUT,
                                              ESP_ZB_ZCL_CLUSTER_SERVER_ROLE);
    ESP_ERROR_CHECK(esp_zb_cluster_update_attr(ai, ESP_ZB_ZCL_ATTR_ANALOG_INPUT_PRESENT_VALUE_ID, &value));
  }
  // Before Zigbee.begin(): make the first ZHA interview see the measured level.
  void seedBattery(float volts) {
    uint8_t level = battery::zclPercentage(battery::percent(volts));
    uint8_t decivolts = level == battery::UNKNOWN ? 0xff : uint8_t(lroundf(volts * 10));
    if (Zigbee.started()) {
      setClusterAttribute(ESP_ZB_ZCL_CLUSTER_ID_POWER_CONFIG, ESP_ZB_ZCL_CLUSTER_SERVER_ROLE,
                          ESP_ZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID, &level);
      setClusterAttribute(ESP_ZB_ZCL_CLUSTER_ID_POWER_CONFIG, ESP_ZB_ZCL_CLUSTER_SERVER_ROLE,
                          ESP_ZB_ZCL_ATTR_POWER_CONFIG_BATTERY_VOLTAGE_ID, &decivolts);
      return;
    }
    auto *power = esp_zb_cluster_list_get_cluster(_cluster_list, ESP_ZB_ZCL_CLUSTER_ID_POWER_CONFIG,
                                                 ESP_ZB_ZCL_CLUSTER_SERVER_ROLE);
    ESP_ERROR_CHECK(esp_zb_cluster_update_attr(power,
        ESP_ZB_ZCL_ATTR_POWER_CONFIG_BATTERY_PERCENTAGE_REMAINING_ID, &level));
    ESP_ERROR_CHECK(esp_zb_cluster_update_attr(power,
        ESP_ZB_ZCL_ATTR_POWER_CONFIG_BATTERY_VOLTAGE_ID, &decivolts));
  }
  bool report(uint16_t cluster, uint16_t attribute) {
    // The sleepy device sends one-shot reports directly, even without a binding.
    esp_zb_zcl_report_attr_cmd_t cmd{};
    cmd.zcl_basic_cmd.src_endpoint = _endpoint;
    cmd.zcl_basic_cmd.dst_endpoint = 1;
    cmd.zcl_basic_cmd.dst_addr_u.addr_short = 0x0000;
    cmd.address_mode = ESP_ZB_APS_ADDR_MODE_16_ENDP_PRESENT;
    cmd.clusterID = cluster;
    cmd.attributeID = attribute;
    cmd.manuf_code = ESP_ZB_ZCL_ATTR_NON_MANUFACTURER_SPECIFIC;
    cmd.direction = ESP_ZB_ZCL_CMD_DIRECTION_TO_CLI;
    cmd.dis_default_resp = false;
    esp_zb_lock_acquire(portMAX_DELAY);
    auto result = esp_zb_zcl_report_attr_cmd_req(&cmd);
    esp_zb_lock_release();
    return result == ESP_OK;
  }
};
