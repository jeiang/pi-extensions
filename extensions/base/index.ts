import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInterrupt } from "./interrupt.ts";
import { registerRuntime } from "./runtime.ts";

export default function (pi: ExtensionAPI) {
	registerRuntime(pi);
	registerInterrupt(pi);
}
