// /chats mostra o agente atribuído de cada chat (encargo 2026-12-30):
// `- <chatJid> (<nome>) [kind] → <display do agente>`; "(default)" só quando
// NÃO há atribuição explícita; self-chat do dono → Eduarda (sem "(default)").
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AdminCommands, type CommandContext, type CommandsWaha } from "../src/commands.js";
import { resolveChatAgentInfo } from "../src/agents.js";
import type { Config } from "../src/config.js";
import { BridgeStore } from "../src/store.js";

const fakeConfig = { wahaSession: "bridge" } as unknown as Config;
const fakeWaha: CommandsWaha = { listChats: async () => [] };
const OWNER_JID = "5511999999999@s.whatsapp.net";

function makeCtx(overrides: Partial<CommandContext> = {}) {
  return { chatJid: OWNER_JID, senderJid: OWNER_JID, isOwner: true, ...overrides };
}

describe("/chats com agente por chat", () => {
  let dir: string;
  let store: BridgeStore;
  let commands: AdminCommands;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-chats-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
    commands = new AdminCommands({
      store,
      waha: fakeWaha,
      config: fakeConfig,
      availableAgents: ["padme", "eduarda"],
      currentAgent: (chatJid) => store.getAgentFor(chatJid),
      chatAgentInfo: (chatJid) =>
        resolveChatAgentInfo(chatJid, { store, botJids: [OWNER_JID] }),
    });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("chat atribuído → display do atribuído, sem '(default)'", async () => {
    store.addChat("47933827298@s.whatsapp.net");
    store.setAgentFor("47933827298@s.whatsapp.net", "eduarda");
    const r = await commands.handleCommand("/chats", makeCtx());
    expect(r.reply).toContain("- 47933827298@s.whatsapp.net [chat] → Eduarda");
    expect(r.reply).not.toContain("→ Eduarda (default)");
  });

  it("chat sem atribuição → display do default + ' (default)'", async () => {
    store.addChat("47933827298@s.whatsapp.net");
    const r = await commands.handleCommand("/chats", makeCtx());
    expect(r.reply).toContain("- 47933827298@s.whatsapp.net [chat] → Padmé (default)");
  });

  it("chat com nome → nome entre parênteses na linha", async () => {
    store.addChat("195357208219716@lid", "Eduarda");
    const r = await commands.handleCommand("/chats", makeCtx());
    expect(r.reply).toContain("- 195357208219716@lid (Eduarda) [chat] → Padmé (default)");
  });

  it("chat sem nome → sem parênteses", async () => {
    store.addChat("47933827298@s.whatsapp.net");
    const r = await commands.handleCommand("/chats", makeCtx());
    expect(r.reply).toContain("- 47933827298@s.whatsapp.net [chat] → Padmé (default)");
    expect(r.reply).not.toContain("47933827298@s.whatsapp.net (");
  });

  it("self-chat/owner → Eduarda fixo, sem '(default)'", async () => {
    store.addChat(OWNER_JID);
    const r = await commands.handleCommand("/chats", makeCtx());
    expect(r.reply).toContain(`- ${OWNER_JID} [chat] → Eduarda`);
    expect(r.reply).not.toContain("→ Eduarda (default)");
  });
});
