#pragma once
#include <stdint.h>
#include <math.h>

namespace battery {
constexpr uint8_t UNKNOWN = 0xff;
// Approximate generic 1S LiPo curve, not a fuel gauge. Tune against the actual cell.
// Sample with HX711 asleep and before Zigbee TX; charging raises the estimate.
inline uint8_t percent(float volts) {
  if (!isfinite(volts) || volts < 2.5f || volts > 4.3f) return UNKNOWN;
  constexpr float voltage[] = {3.30f, 3.50f, 3.60f, 3.70f, 3.75f, 3.80f,
                               3.85f, 3.90f, 4.00f, 4.10f, 4.20f};
  constexpr uint8_t level[] = {0, 5, 10, 20, 40, 50, 60, 70, 80, 90, 100};
  if (volts <= voltage[0]) return 0;
  for (unsigned i = 1; i < sizeof(level); ++i) {
    if (volts <= voltage[i]) {
      float fraction = (volts - voltage[i - 1]) / (voltage[i] - voltage[i - 1]);
      return uint8_t(lroundf(level[i - 1] + fraction * (level[i] - level[i - 1])));
    }
  }
  return 100;
}
inline uint8_t zclPercentage(uint8_t percentage) {
  return percentage <= 100 ? percentage * 2 : UNKNOWN; // ZCL half-percent units
}
} // namespace battery
