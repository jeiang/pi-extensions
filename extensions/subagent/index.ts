import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LINK_ENV, registerChildLink } from "../base/link.ts";
import { cwd, env } from "../base/runtime.ts";
import { registerSubagent } from "./subagent.ts";

export default function (pi: ExtensionAPI) {
	registerSubagent(pi, { cwd: () => cwd(), env });
	const link = process.env[LINK_ENV];
	if (link) registerChildLink(pi, link);
}
