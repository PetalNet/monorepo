#include "../zigbee_scale/SettledWeight.h"
#include <cassert>

int main() {
  SettledWeight w;
  // A balanced but moving load has a steady mean; it must not lock.
  for (int i = 0; i < 60; ++i) assert(std::isnan(w.push(i % 2 ? 58 : 62)));
  assert(std::isnan(w.push(0)));
  // A slow ramp passes the within-block check, but not the between-block check.
  for (int i = 0; i < 60; ++i) assert(std::isnan(w.push(60 + i * 0.03f)));
  assert(std::isnan(w.push(0)));
  for (int i = 0; i < 29; ++i) assert(std::isnan(w.push(i % 2 ? 61.2f : 62.8f)));
  assert(w.push(61.2f) == 62.f);
}
