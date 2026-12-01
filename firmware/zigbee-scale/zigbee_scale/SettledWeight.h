#pragma once
#include <cmath>
#include <cstdint>

struct SettledWeight {
  static constexpr int nominalEmpty = 110900, countsPerLb = 10025;
  int32_t samples[16]{};
  uint32_t times[16]{}, previous = 0, stableFrom = 0, stableAt = 0;
  int used = 0, next = 0, empty = 0;
  int32_t emptyLow = 0, emptyHigh = 0, emptySum = 0;
  bool loaded = false;
  float tare = NAN, stableRaw = NAN, bestDeviation = 0.4f * countsPerLb;

  float pounds() const { return (stableRaw - tare) / countsPerLb; }

  bool push(uint32_t now, int32_t raw) {
    if (now - previous > 250) { used = 0; empty = 0; stableRaw = NAN; bestDeviation = 0.4f * countsPerLb; }
    previous = now;
    const float lb = (raw - nominalEmpty) / float(countsPerLb);
    if (std::fabs(lb) <= 2.f) {
      used = 0;
      if (!empty || raw < emptyHigh - 0.2f * countsPerLb || raw > emptyLow + 0.2f * countsPerLb) {
        empty = emptySum = 0;
        emptyLow = emptyHigh = raw;
      }
      if (raw < emptyLow) emptyLow = raw;
      if (raw > emptyHigh) emptyHigh = raw;
      emptySum += raw;
      if (++empty < 5) return false;
      tare = emptySum / 5.f;
      empty = 0;
      return loaded && std::isfinite(stableRaw);
    }
    empty = 0;
    if (lb < 4.41f || lb > 397.f) { used = 0; return false; }
    loaded = true;
    samples[next] = raw;
    times[next] = now;
    next = (next + 1) % 16;
    if (used < 16) ++used;
    if (used < 16 || now - times[next] < 1200 || now - times[next] > 2000) return false;
    int32_t sum = 0;
    for (auto sample : samples) sum += sample;
    float mean = sum / 16.f;
    float deviation = 0;
    for (auto sample : samples) deviation = std::fmax(deviation, std::fabs(sample - mean));
    if (deviation > bestDeviation) return false;
    bestDeviation = deviation;
    stableRaw = mean;
    stableFrom = times[next];
    stableAt = now;
    return false;
  }
};
