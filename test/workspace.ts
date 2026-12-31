import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import base from "../extensions/base/index.ts";
import exec from "../extensions/exec/index.ts";
import files from "../extensions/files/index.ts";
import subagent from "../extensions/subagent/index.ts";
import worktree from "../extensions/worktree/index.ts";

export default function (pi: ExtensionAPI) {
	base(pi);
	files(pi);
	exec(pi);
	worktree(pi);
	subagent(pi);
}
