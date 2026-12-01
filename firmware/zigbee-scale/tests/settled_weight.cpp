#include "../zigbee_scale/SettledWeight.h"
#include <cassert>

int main() {
  SettledWeight w;
  uint32_t t = 0;
  auto sample = [&](int raw) { return w.push(t += 100, raw); };
  for (int i = 0; i < 40; ++i) assert(!sample(900000 + (i % 2 ? 4200 : -4200)));
  for (int i = 0; i < 5; ++i) assert(!sample(116000));
  assert(std::isnan(w.pounds()));
  for (int i = 0; i < 24; ++i) assert(!sample(1319000 + (i % 2 ? 3000 : -3000)));
  assert(w.pounds() == 120.f);  // VS falling here uses the pre-load baseline.
  for (int i = 0; i < 24; ++i) assert(!sample(900000 + (i % 2 ? 3900 : -3900)));
  assert(!sample(480000));
  for (int i = 0; i < 4; ++i) assert(!sample(116500));
  assert(sample(116500));
  assert(w.stableRaw == 1319000);
  assert(w.tare == 116500);
  SettledWeight noEmpty;
  for (int i = 0; i < 20; ++i) assert(!noEmpty.push(i * 100, 1319000));
  assert(std::isnan(noEmpty.pounds()));
}
