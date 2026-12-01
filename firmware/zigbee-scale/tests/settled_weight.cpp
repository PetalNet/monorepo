#include "../zigbee_scale/SettledWeight.h"
#include <cassert>

int main() {
  SettledWeight w;
  uint32_t t = 0;
  auto sample = [&](int raw) { return w.push(t += 100, raw); };
  for (int i = 0; i < 40; ++i) assert(!sample(900000 + (i % 2 ? 2100 : -2100)));
  for (int i = 0; i < 3; ++i) assert(!sample(110900));
  for (int i = 0; i < 18; ++i) assert(!sample(900000));
  for (int i = 0; i < 24; ++i) assert(!sample(1300000 + (i % 2 ? 1900 : -1900)));
  assert(!sample(480000));
  assert(!sample(110900));
  assert(!sample(110900));
  assert(sample(110900));
  assert(w.stableRaw == 1300000);
  assert(!sample(110900));
}
