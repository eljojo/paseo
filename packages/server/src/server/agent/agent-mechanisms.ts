import type { TerminalManager } from "../../terminal/terminal-manager.js";
import type { TerminalSession } from "../../terminal/terminal.js";
import { PaseoToolInputError } from "./tools/types.js";

/**
 * Daemon capabilities an operator can turn off for agents and every other MCP caller while the
 * app keeps them (`daemon.tools.agentTerminals`, `daemon.tools.agentRepositoryAutomation`).
 * Each one starts processes from the daemon, outside any sandbox an agent's launch applies.
 */
export type AgentMechanism = "terminals" | "repositoryAutomation";

const REFUSALS: Record<AgentMechanism, string> = {
  terminals:
    "Terminals are turned off for agents on this host (daemon.tools.agentTerminals is false): an agent may not create a terminal or send one input. Run the command in your own shell instead.",
  repositoryAutomation:
    "Repository automation is turned off for agents on this host (daemon.tools.agentRepositoryAutomation is false): paseo.json scripts, services, setup and teardown commands do not run on an agent's behalf. Run the command in your own shell instead.",
};

export class AgentMechanismDisabledError extends PaseoToolInputError {
  constructor(readonly mechanism: AgentMechanism) {
    super(REFUSALS[mechanism]);
    this.name = "AgentMechanismDisabledError";
  }
}

/**
 * The terminal manager MCP tools get while agent terminals are off. Creating a terminal and
 * sending one input fail here, so a tool added later that reaches terminals through its
 * dependencies is refused without knowing about the switch. Reading and killing still work.
 */
export function refuseAgentTerminals<T extends TerminalManager>(manager: T): T {
  return {
    ...manager,
    async createTerminal() {
      throw new AgentMechanismDisabledError("terminals");
    },
    getTerminal(id: string) {
      const session = manager.getTerminal(id);
      return session ? refuseInput(session) : undefined;
    },
  } as T;
}

function refuseInput(session: TerminalSession): TerminalSession {
  return new Proxy(session, {
    get(target, property) {
      if (property === "send") {
        return () => {
          throw new AgentMechanismDisabledError("terminals");
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Wraps the daemon's own terminal manager: a terminal whose origin is an agent is refused, while
 * the app, scripts and worktree terminals keep working. Backs up `refuseAgentTerminals` for any
 * path that reaches the daemon's manager directly with an agent origin.
 */
export function refuseAgentOriginTerminals<T extends TerminalManager>(manager: T): T {
  return {
    ...manager,
    async createTerminal(options: Parameters<TerminalManager["createTerminal"]>[0]) {
      if (options.origin?.source === "agent") {
        throw new AgentMechanismDisabledError("terminals");
      }
      return manager.createTerminal(options);
    },
  } as T;
}

export interface AgentMechanismSettings {
  agentTerminals?: boolean;
  agentRepositoryAutomation?: boolean;
}

/** The mechanisms the daemon config turns off for MCP callers. Both default to on. */
export function disabledAgentMechanisms(settings: AgentMechanismSettings): Set<AgentMechanism> {
  const disabled = new Set<AgentMechanism>();
  if (settings.agentTerminals === false) disabled.add("terminals");
  if (settings.agentRepositoryAutomation === false) disabled.add("repositoryAutomation");
  return disabled;
}

/** What MCP callers get for a mechanism: the daemon's own service while it is on. */
export function serviceForMechanism<T>(input: {
  disabled: ReadonlySet<AgentMechanism>;
  mechanism: AgentMechanism;
  whenOn: T;
  whenOff: () => T;
}): T {
  return input.disabled.has(input.mechanism) ? input.whenOff() : input.whenOn;
}
