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

// Regressão (fix assign-fold-aliases): a mesma pessoa aparece como DOIS
// chats no WhatsApp/Baileys (PN @s.whatsapp.net e LID @lid). O roteamento é
// chaveado por JID exato, então /assign num formulário só mudava o agente
// de UM dos chats. Decisão do Vicente: fold NA ESCRITA — /assign grava a
// mesma atribuição para TODOS os aliases do contato (leitura segue sem fold).
describe("/assign com aliases PN ↔ LID (fold na escrita)", () => {
  let dir: string;
  let store: BridgeStore;
  let commands: AdminCommands;
  let dropped: string[];

  const PN = "5521999998888@s.whatsapp.net";
  const LID = "1999888777@lid";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-alias-"));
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

  it("assign em chat PN grava a MESMA atribuição no LID alias (e derruba as 2 sessões)", async () => {
    const persona = "5521999998888";
    store.addChat(PN, "Bruno", persona);
    store.addChatAlias(LID, "Bruno", "chat", persona);
    const r = await commands.handleCommand("/assign 2", makeCtx({ chatJid: PN }));
    expect(r.reply).toContain(`Agente Eduarda atribuído ao chat ${PN}`);
    expect(r.reply).toContain(`+1 alias: ${LID}`);
    expect(store.getAssignedAgent(PN)).toBe("eduarda");
    expect(store.getAssignedAgent(LID)).toBe("eduarda"); // alias recebe o MESMO agente
    expect(dropped).toEqual([PN, LID]); // sessão derrubada de cada JID gravado
  });

  it("assign por NOME resolve o contato e grava nos aliases", async () => {
    const persona = "5521999998888";
    store.addChat(PN, "Bruno", persona);
    store.addChatAlias(LID, "Bruno", "chat", persona);
    const r = await commands.handleCommand("/assign eduarda Bruno", makeCtx());
    expect(store.getAssignedAgent(PN)).toBe("eduarda");
    expect(store.getAssignedAgent(LID)).toBe("eduarda");
    expect(r.reply).toContain(`+1 alias: ${LID}`);
  });

  it("contato SEM alias grava só o JID alvo (comportamento atual mantido)", async () => {
    store.addChat(PN, "Sem Alias");
    const r = await commands.handleCommand("/assign eduarda Sem Alias", makeCtx());
    expect(r.reply).toBe(`Agente Eduarda atribuído ao chat ${PN}.`);
    expect(store.getAssignedAgent(PN)).toBe("eduarda");
    expect(dropped).toEqual([PN]);
    expect(store.getAssignedAgent(LID)).toBeUndefined();
  });

  it("GRUPO (@g.us) nunca ganha alias de contato", async () => {
    const gid = "120363021212@g.us";
    store.addGroup(gid, "IA");
    expect(store.getAliasChatJids(gid)).toEqual([]);
    const r = await commands.handleCommand(`/assign eduarda ${gid}`, makeCtx());
    expect(r.reply).toBe("Agente Eduarda atribuído ao chat 120363021212@g.us.");
    expect(store.getAssignedAgent(gid)).toBe("eduarda");
  });

  it("assign no LID grava também no PN (fold bidirecional)", async () => {
    const persona = "5521999998888";
    store.addChat(PN, "Bruno", persona);
    store.addChatAlias(LID, "Bruno", "chat", persona);
    const r = await commands.handleCommand("/assign 3", makeCtx({ chatJid: LID }));
    expect(store.getAssignedAgent(LID)).toBe("agrinho");
    expect(store.getAssignedAgent(PN)).toBe("agrinho");
    expect(r.reply).toContain(`+1 alias: ${PN}`);
  });
});

// Regressão: /assign <n> deve aceitar EXATAMENTE o agente exibido na
// posição n de /agents — inclusive quando availableAgents chega na ordem
// crua do readdirSync (eduarda antes de padme). Antes do fix, o número era
// indexado no array cru enquanto a listagem ordenava com o default primeiro.
describe("/agents ↔ /assign consistência de ids (ordem crua do readdir)", () => {
  let dir: string;
  let store: BridgeStore;
  let commands: AdminCommands;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-ids-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
    commands = new AdminCommands({
      store,
      waha: fakeWaha,
      config: fakeConfig,
      // Ordem crua: readdirSync devolve eduarda antes de padme.
      availableAgents: ["eduarda", "padme", "agrinho"],
      currentAgent: (chatJid) => store.getAgentFor(chatJid),
      setAgentFor: (chatJid, agent) => store.setAgentFor(chatJid, agent),
      isSelfChat: (chatJid) => chatJid.startsWith("559999999999"),
      dropChatSession: async () => "sessão descartada",
    });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("(a) /assign 1 atribui o agente da posição 1 de /agents (padme)", async () => {
    const listing = await commands.handleCommand("/agents", makeCtx());
    expect(listing.reply).toContain("1. padme (default)");
    const r = await commands.handleCommand("/assign 1", makeCtx());
    expect(r.reply).toContain("Padmé atribuído");
    expect(store.getAgentFor("5511999999999@s.whatsapp.net")).toBe("padme");
  });

  it("(b) primeira e última posições consistentes com 2 agentes", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "multiagente-ids2-"));
    try {
      const store2 = new BridgeStore(join(dir2, "bridge.sqlite3"));
      const cmds2 = new AdminCommands({
        store: store2,
        waha: fakeWaha,
        config: fakeConfig,
        availableAgents: ["padme", "eduarda"],
        currentAgent: (chatJid) => store2.getAgentFor(chatJid),
        setAgentFor: (chatJid, agent) => store2.setAgentFor(chatJid, agent),
        isSelfChat: (chatJid) => chatJid.startsWith("559999999999"),
        dropChatSession: async () => "sessão descartada",
      });
      const listing = await cmds2.handleCommand("/agents", makeCtx());
      expect(listing.reply).toContain("2. eduarda");
      const r = await cmds2.handleCommand("/assign 2", makeCtx());
      expect(r.reply).toContain("Eduarda atribuído");
      expect(store2.getAgentFor("5511999999999@s.whatsapp.net")).toBe("eduarda");
      store2.close();
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("(c) posição inexistente → 'Agente inválido'", async () => {
    const r = await commands.handleCommand("/assign 9", makeCtx());
    expect(r.reply).toContain("Agente inválido");
  });

  it("(d) toda posição n de /assign corresponde à linha n de /agents", async () => {
    const listing = await commands.handleCommand("/agents", makeCtx());
    const expected = ["padme", "eduarda", "agrinho"];
    for (let n = 1; n <= expected.length; n++) {
      expect(listing.reply).toContain(`${n}. ${expected[n - 1]}`);
      const r = await commands.handleCommand(`/assign ${n}`, makeCtx());
      expect(r.reply).not.toContain("Agente inválido");
      expect(store.getAgentFor("5511999999999@s.whatsapp.net")).toBe(expected[n - 1]);
    }
  });
});
