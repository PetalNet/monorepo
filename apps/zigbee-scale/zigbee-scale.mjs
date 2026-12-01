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
			unit: "kg",
			description: "Settled platform weight",
			access: "STATE",
			reporting: false,
			homeassistant: { deviceClass: "weight" },
		}),
		battery({ percentage: true, percentageReporting: false }),
	],
};
