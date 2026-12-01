# Zigbee scale logger

The XIAO ESP32-C6 listens to a TH231L through a second HX711. The original board still excites the bridge, weighs and drives the display. Only connect A+/A− of the added HX711 to S+/S− respectively; leave its E+/E− and B inputs disconnected. The boards share ground and run at 3.3 V. Do not connect battery voltage directly to an ADC pin.

| XIAO pin | Connection                                                      |
| -------- | --------------------------------------------------------------- |
| D0       | Midpoint of 470 kΩ / 470 kΩ divider across the single-cell LiPo |
| D1       | Stock screen-on/excitation signal VS (about 2.36 V on)          |
| D4       | Added HX711 DT (channel A, gain 128, 10 SPS)                    |
| D6       | Added HX711 SCK; held high in sleep                             |

Leave D2, D5 and D7 unused. USB CDC **must** be enabled: D6 doubles as UART TX. For another scale, set `nominalEmpty` in `SettledWeight.h` to its **screen-on empty** count and divide the loaded-minus-empty count by a known load in pounds for `countsPerLb`. The nominal value only identifies plausible empty samples; the actual tare is measured each cycle. The screen-off count is not a tare.

## Build and pair

With Arduino CLI and Espressif's `esp32:esp32@3.3.12` core installed, run from this directory:

```sh
board=esp32:esp32:XIAO_ESP32C6:CDCOnBoot=cdc,ZigbeeMode=ed,PartitionScheme=zigbee
arduino-cli compile --fqbn "$board" --build-path build \
  --build-property compiler.c.elf.extra_flags=-Wl,--wrap=esp_zb_app_signal_handler zigbee_scale
arduino-cli board list
```

In Home Assistant, open **Settings → Devices & services → Zigbee Home Automation → Add device**. With the platform empty, upload with `arduino-cli upload --fqbn "$board" --port PORT --input-dir build zigbee_scale`, substituting the enumerated port. Reset reopens the join window without erasing network credentials. Wait until the interview finishes before stepping on.

Endpoint 10 exposes Analog Input `presentValue` in lb (engineering units 40, pounds-mass) and Power Configuration `batteryPercentageRemaining` in half-percent units. After upgrading from kg, refresh the cached engineering units before weighing. The battery percentage estimates charge from voltage; it is not a fuel gauge, particularly while USB is charging. The first boot reports battery; weight is unknown until a stable load is observed. Reports go directly to coordinator endpoint 1. A queued report is not proof that Home Assistant received it.

The device advertises its receiver on during radio sessions so the parent can answer a secure rejoin directly. It remains an end device, not a router. On battery, deep sleep switches the radio off; do not rely on inbound commands being buffered while it sleeps. The stock 64-minute child aging timeout and 3-second keepalive apply while the stack runs. After a long sleep it must reattach. Only the latest undelivered weight is retained: a new accepted weight replaces it, and idle timer wakes do not bring up the radio just to retry.

## Check the physical build

After each wake the logger allows ten seconds for an awake USB data host to enumerate, polling the stock display during that window. Once detected, host frames keep the logger and serial port awake between weigh-ins even with the serial monitor closed. This detects USB data, not VBUS: a charger, charge-only cable or suspended bus cannot keep the board awake. The same ten-second window runs on battery before the five-second timer sleep, increasing idle draw. The HX711 stays powered down between acquisitions. The serial `deepSleeps` counter counts sleep entries since the last cold reset.

Leave the scale empty with the LCD off. Step on, stand still until the stock display locks, note its reading and time, then step off. The logger keeps the quietest 16-sample window spanning 1.2–2 seconds, with all readings within 0.4 lb of their mean. Five quiet empty readings supply a fresh tare. It reports on step-off, or when the stock excitation turns off if a pre-load tare was available. Without both a fresh tare and a steady load, it discards the cycle. USB diagnostics give raw counts, tare, window and end times, kg and lb. Compare the single new HA reading with the LCD in matching units; repeat on battery.

VS must stay above 1.35 V for 50 ms. Deep sleep arms D1 high when waiting for a new event, with a five-second timer as a backup. A qualified timer wake or three unqualified GPIO wakes disable GPIO wake until reset. After weighing, the timer watches for the display to go off before rearming. The HX711 and radio remain off during idle ADC checks. The 115200-baud USB diagnostic on acquisition prints `wake=GPIO` or `wake=timer`, false-wake count and fallback state. Repeated timer captures or false wakes indicate digital wake isn't reliable; timer captures still count as measurements. For longer battery life, use a 3.3 V level conditioner that also rejects the stock board's 2–3 ms pulses before removing the backup timer. Measure whole-board current before estimating runtime.

Also check the stock LCD with a known load after the logger has slept. The original calibration was taken with the second HX711 awake. A change in displayed weight after sleep could indicate bridge loading by the powered-down HX711; investigate that before adjusting the logger's calibration.

## Optional Zigbee2MQTT converter

Only if using Zigbee2MQTT **instead of** ZHA: in the Zigbee2MQTT frontend, open **Settings → Dev console → External converters**, add `zigbee-scale.mjs` with the contents below, and save before pairing. The host provides `zigbee-herdsman-converters`; nothing extra runs on the scale.

```js
import { battery, numeric } from "zigbee-herdsman-converters/lib/modernExtend";

export default {
	zigbeeModel: ["ZigbeeScale"],
	model: "ZigbeeScale",
	vendor: "DIY",
	description: "Bathroom scale logger",
	extend: [
		numeric({
			name: "weight",
			cluster: "genAnalogInput",
			attribute: "presentValue",
			unit: "lb",
			description: "Settled platform weight",
			access: "STATE",
			reporting: false,
			homeassistant: { deviceClass: "weight" },
		}),
		battery({ percentage: true, percentageReporting: false }),
	],
};
```
