#pragma once
#include <cmath>

// At 10 SPS, compare three consecutive one-second means. A quiet average
// alone could hide someone moving back and forth on the platform.
struct SettledWeight {
  int n = 0;
  float sum = 0, low = 0, high = 0, means[3]{};

  float push(float kg) {
    if (!(kg >= 2 && kg <= 180)) { n = 0; return NAN; }
    if (n % 10 == 0) { low = high = kg; sum = 0; }
    low = fminf(low, kg);
    high = fmaxf(high, kg);
    if (high - low > 2.3f) { n = 0; return NAN; }
    sum += kg;
    if (++n % 10) return NAN;
    means[(n / 10 - 1) % 3] = sum / 10;
    if (n < 30) return NAN;
    float a = means[0], b = means[1], c = means[2];
    if (fmaxf(a, fmaxf(b, c)) - fminf(a, fminf(b, c)) > 0.35f) return NAN;
    return roundf((a + b + c) / 3 * 10) / 10;
  }
};
