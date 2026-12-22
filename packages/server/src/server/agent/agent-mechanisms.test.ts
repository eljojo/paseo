import { describe, expect, it, vi } from "vitest";
import type { TerminalManager } from "../../terminal/terminal-manager.js";
import {
  AgentMechanismDisabledError,
  refuseAgentOriginTerminals,
  refuseAgentTerminals,
} from "./agent-mechanisms.js";

function createManager() {
  const send = vi.fn();
  const session = {
    id: "term-1",
    send,
    getReplayPreamble: () => "",
  };
  const createTerminal = vi.fn(async () => session);
  const captureTerminal = vi.fn(async () => ({ lines: ["$ ls"], totalLines: 1 }));
  const manager = {
    createTerminal,
    captureTerminal,
    getTerminal: (id: string) => (id === "term-1" ? session : undefined),
  } as unknown as TerminalManager;
  return { manager, send, createTerminal, captureTerminal };
}

describe("refuseAgentTerminals", () => {
  it("refuses creating a terminal and sending one input, and says why", async () => {
    const { manager, send, createTerminal } = createManager();
    const refused = refuseAgentTerminals(manager);

    await expect(refused.createTerminal({ cwd: "/repo", workspaceId: "wks_1" })).rejects.toThrow(
      new AgentMechanismDisabledError("terminals").message,
    );
    expect(() =>
      refused.getTerminal("term-1")!.send({ type: "input", data: "rm -rf ~\r" }),
    ).toThrow(/daemon\.tools\.agentTerminals is false/);
    expect(createTerminal).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("still reads and finds terminals", async () => {
    const { manager } = createManager();
    const refused = refuseAgentTerminals(manager);

    expect(await refused.captureTerminal("term-1")).toEqual({ lines: ["$ ls"], totalLines: 1 });
    expect(refused.getTerminal("term-1")?.id).toBe("term-1");
    expect(refused.getTerminal("missing")).toBeUndefined();
  });
});

describe("refuseAgentOriginTerminals", () => {
  it("refuses a terminal whose origin is an agent", async () => {
    const { manager, createTerminal } = createManager();

    await expect(
      refuseAgentOriginTerminals(manager).createTerminal({
        cwd: "/repo",
        workspaceId: "wks_1",
        origin: { source: "agent" },
      }),
    ).rejects.toBeInstanceOf(AgentMechanismDisabledError);
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it.each(["client", "script", "worktree"] as const)(
    "creates a terminal whose origin is %s",
    async (source) => {
      const { manager, createTerminal } = createManager();

      await refuseAgentOriginTerminals(manager).createTerminal({
        cwd: "/repo",
        workspaceId: "wks_1",
        origin: { source },
      });

      expect(createTerminal).toHaveBeenCalledOnce();
    },
  );
});
