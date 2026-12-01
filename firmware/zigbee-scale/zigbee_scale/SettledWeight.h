#pragma once
#include <cmath>
#include <cstdint>

struct SettledWeight {
  static constexpr int tare = 110900, countsPerLb = 10025;
  int32_t samples[16]{};
  uint32_t times[16]{}, previous = 0, stableFrom = 0, stableAt = 0;
  int used = 0, next = 0, empty = 0;
  float stableRaw = NAN;

  bool push(uint32_t now, int32_t raw) {
    if (now - previous > 250) { used = 0; empty = 0; stableRaw = NAN; }
    previous = now;
    const float lb = (raw - tare) / float(countsPerLb);
    if (std::fabs(lb) <= 1.f) {
      used = 0;
      return ++empty == 3 && std::isfinite(stableRaw);
    }
    empty = 0;
    if (lb < 4.41f || lb > 397.f) { used = 0; return false; }
    samples[next] = raw;
    times[next] = now;
    next = (next + 1) % 16;
    if (used < 16) ++used;
    if (used < 16 || now - times[next] < 1200 || now - times[next] > 2000) return false;
    int32_t sum = 0;
    for (auto sample : samples) sum += sample;
    float mean = sum / 16.f;
    for (auto sample : samples) if (std::fabs(sample - mean) > 0.2f * countsPerLb) return false;
    stableRaw = mean;
    stableFrom = times[next];
    stableAt = now;
    return false;
  }
};
