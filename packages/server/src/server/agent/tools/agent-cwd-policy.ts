import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { expandUserPath, isSameOrDescendantPath } from "../../path-utils.js";
import { PaseoToolInputError } from "./types.js";

/** Where MCP callers may start agents, workspaces and scheduled runs (`daemon.tools.agentCwd`). */
export interface AgentCwdPolicy {
  requireGitWorkTree?: boolean;
  deniedPrefixes?: readonly string[];
}

export class AgentCwdRefusedError extends PaseoToolInputError {
  constructor(
    readonly tool: string,
    readonly cwd: string,
    reason: string,
  ) {
    super(`${tool} refused cwd ${cwd}: ${reason} ${WHAT_TO_DO_INSTEAD}`);
    this.name = "AgentCwdRefusedError";
  }
}

const WHAT_TO_DO_INSTEAD =
  'Work inside one repository checkout: omit cwd to stay in your own workspace, pass the path of a checkout, or call create_workspace with isolation "worktree" and the repository\'s path for a fresh worktree.';

export async function assertAgentCwdAllowed(input: {
  policy: AgentCwdPolicy | undefined;
  tool: string;
  cwd: string;
}): Promise<void> {
  const { policy, tool, cwd } = input;
  if (!policy) return;
  // Both spellings: a symlinked prefix (macOS /tmp is /private/tmp) must catch either one.
  const cwdForms = await pathForms(cwd);
  for (const prefix of policy.deniedPrefixes ?? []) {
    const prefixForms = await pathForms(expandUserPath(prefix));
    const denied = cwdForms.some((form) =>
      prefixForms.some((prefixForm) => isSameOrDescendantPath(prefixForm, form)),
    );
    if (denied) {
      throw new AgentCwdRefusedError(
        tool,
        cwd,
        `it is inside ${prefix}, where agents on this host may not work.`,
      );
    }
  }
  if (policy.requireGitWorkTree && !(await isInsideGitWorkTree(cwdForms[cwdForms.length - 1]))) {
    throw new AgentCwdRefusedError(
      tool,
      cwd,
      "it is not inside a git work tree. Agents on this host work only inside a repository checkout, never in /tmp, a home directory, or a folder that holds several checkouts.",
    );
  }
}

async function pathForms(value: string): Promise<string[]> {
  const resolved = path.resolve(value);
  try {
    const real = await realpath(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch (error) {
    if (isMissingPathError(error)) return [resolved];
    throw error;
  }
}

// Looks for the .git entry (a directory, or the file a linked worktree uses) on the file system
// instead of asking `git rev-parse`, which refuses a repository owned by another user unless
// safe.directory lists it: the daemon and its agents often run as different users.
async function isInsideGitWorkTree(directory: string): Promise<boolean> {
  let current = directory;
  while (true) {
    try {
      await stat(path.join(current, ".git"));
      return true;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
