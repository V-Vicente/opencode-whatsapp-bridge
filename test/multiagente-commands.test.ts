// Multi-agente (feat/multiagente-padme) M4: /agents e /assign (owner-only).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AdminCommands, type CommandContext, type CommandsWaha } from "../src/commands.js";
import type { Config } from "../src/config.js";
import { BridgeStore } from "../src/store.js";

const fakeConfig = { wahaSession: "bridge" } as unknown as Config;

const fakeWaha: CommandsWaha = { listChats: async () => [] };

function makeCtx(overrides: Partial<CommandContext> = {}) {
  return {
    chatJid: "5511999999999@s.whatsapp.net",
    senderJid: "5511999999999@s.whatsapp.net",
    isOwner: true,
    ...overrides,
  };
}

describe("/agents e /assign (multi-agente)", () => {
  let dir: string;
  let store: BridgeStore;
  let commands: AdminCommands;
  let dropped: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-cmds-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
    dropped = [];
    commands = new AdminCommands({
      store,
      waha: fakeWaha,
      config: fakeConfig,
      availableAgents: ["padme", "eduarda", "agrinho"],
      currentAgent: (chatJid) => store.getAgentFor(chatJid),
      setAgentFor: (chatJid, agent) => store.setAgentFor(chatJid, agent),
      isSelfChat: (chatJid) => chatJid.startsWith("559999999999"),
      dropChatSession: async (chatJid) => {
        dropped.push(chatJid);
        return "sessão descartada";
      },
    });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("/agents lista numerada com default e o agente atual do chat", async () => {
    const r = await commands.handleCommand("/agents", makeCtx());
    expect(r.handled).toBe(true);
    expect(r.reply).toContain("1. padme (default)");
    expect(r.reply).toContain("2. eduarda");
    expect(r.reply).toContain("3. agrinho");
    expect(r.reply).toContain("padme"); // agente atual (default)
  });

  it("/assign <número> confirma e persiste no store", async () => {
    const r = await commands.handleCommand("/assign 2", makeCtx());
    expect(r.reply).toBe("Agente Eduarda atribuído ao chat 5511999999999@s.whatsapp.net.");
    expect(store.getAgentFor("5511999999999@s.whatsapp.net")).toBe("eduarda");
    expect(dropped).toEqual(["5511999999999@s.whatsapp.net"]); // sessão derrubada
  });

  it("/assign <nome> confirma; /assign com alvo por nome resolve o chat", async () => {
    store.addChat("5522888888888@s.whatsapp.net", "Maria");
    const r = await commands.handleCommand("/assign eduarda Maria", makeCtx());
    expect(r.reply).toContain("Agente Eduarda atribuído ao chat 5522888888888@s.whatsapp.net.");
    expect(store.getAgentFor("5522888888888@s.whatsapp.net")).toBe("eduarda");
  });

  it("/assign com id inválido → erro claro", async () => {
    const r = await commands.handleCommand("/assign 9", makeCtx());
    expect(r.reply).toContain("Agente inválido");
    const r2 = await commands.handleCommand("/assign fantasminha", makeCtx());
    expect(r2.reply).toContain("Agente inválido");
    expect(dropped).toHaveLength(0);
  });

  it("/assign em self-chat → recusa (owner é sempre eduarda)", async () => {
    const r = await commands.handleCommand("/assign 1", makeCtx({ chatJid: "559999999999@s.whatsapp.net" }));
    expect(r.reply).toContain("SEMPRE Eduarda");
    expect(dropped).toHaveLength(0);
  });

  it("não-owner recusado em /agents e /assign (guarda global)", async () => {
    const r1 = await commands.handleCommand("/agents", makeCtx({ isOwner: false }));
    expect(r1.reply).toContain("Apenas o dono");
    const r2 = await commands.handleCommand("/assign 1", makeCtx({ isOwner: false }));
    expect(r2.reply).toContain("Apenas o dono");
  });

  it("/help contém /agents e /assign", async () => {
    const r = await commands.handleCommand("/help", makeCtx());
    expect(r.reply).toContain("/agents");
    expect(r.reply).toContain("/assign");
  });
});
