import { homedir } from "node:os";
import { join } from "node:path";

/** Set in every subagent child, whose tools read and never change anything. */
export const CHILD_ENV = "PI_SUBAGENT";

/** pi's agent directory, for code that also runs outside pi, which alone supplies the package with `getAgentDir`. */
export const agentDir = (): string => process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=\/|$)/, homedir()) || join(homedir(), ".pi", "agent");
