// feat/lid-autochat (S4): comandos de gerenciamento da blacklist de LIDs.
// /blacklist lista (JID + nome); /blacklist-add aceita número E.164 (vira
// PN @s.whatsapp.net) ou JID explícito como veio (@lid etc.), idempotente;
// /blacklist-remove aceita PN, LID ou NOME (único remove; ambíguo pede
// desambiguação; inexistente → "não encontrado").
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AdminCommands, type CommandContext, type CommandsWaha } from "../src/commands.js";
import type { Config } from "../src/config.js";
import { BridgeStore } from "../src/store.js";

const fakeConfig = { wahaSession: "bridge" } as unknown as Config;

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    chatJid: "5511999999999@s.whatsapp.net",
    senderJid: "5511999999999@s.whatsapp.net",
    isOwner: true,
    ...overrides,
  };
}

describe("comandos de blacklist (feat/lid-autochat S4)", () => {
  let store: BridgeStore;
  let commands: AdminCommands;
  let waha: CommandsWaha;

  beforeEach(() => {
    const dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-bl-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    waha = { listChats: async () => [] };
    commands = new AdminCommands({ store, waha, config: fakeConfig });
  });
  afterEach(() => {
    store.close();
  });

  it("/blacklist vazia → 'Blacklist vazia.'; com itens lista JID + nome", async () => {
    expect((await commands.handleCommand("/blacklist", makeCtx())).reply).toBe("Blacklist vazia.");
    store.blacklistLid("195357208219716@lid", "Eduarda");
    store.blacklistLid("999999999999@lid");
    const reply = (await commands.handleCommand("/blacklist", makeCtx())).reply ?? "";
    expect(reply).toContain("195357208219716@lid (Eduarda)");
    expect(reply).toContain("999999999999@lid");
  });

  it("/blacklist-add com número normaliza para PN; com JID @lid registra como veio", async () => {
    const r1 = (await commands.handleCommand("/blacklist-add 47 93384-0511 Eduarda", makeCtx())).reply ?? "";
    expect(r1).toContain("5547933840511@s.whatsapp.net");
    expect(store.isBlacklisted("5547933840511@s.whatsapp.net")).toBe(true);
    expect(store.listBlacklist().find((b) => b.chatJid === "5547933840511@s.whatsapp.net")?.name).toBe("Eduarda");

    const r2 = (await commands.handleCommand("/blacklist-add 888777666555@lid spam", makeCtx())).reply ?? "";
    expect(r2).toContain("888777666555@lid");
    expect(store.isBlacklisted("888777666555@lid")).toBe(true);
  });

  it("/blacklist-add é idempotente e valida entrada", async () => {
    await commands.handleCommand("/blacklist-add 5547933840511", makeCtx());
    const again = (await commands.handleCommand("/blacklist-add 5547933840511", makeCtx())).reply ?? "";
    expect(again.toLowerCase()).toContain("já");
    expect(store.listBlacklist().filter((b) => b.chatJid === "5547933840511@s.whatsapp.net")).toHaveLength(1);
    const bad = (await commands.handleCommand("/blacklist-add lixo", makeCtx())).reply ?? "";
    expect(bad).toMatch(/inválido|Uso/i);
  });

  it("/blacklist-remove por PN, por LID e por NOME único", async () => {
    store.blacklistLid("5547933840511@s.whatsapp.net", "Eduarda");
    store.blacklistLid("888777666555@lid", "Spam Bot");
    expect((await commands.handleCommand("/blacklist-remove 5547933840511", makeCtx())).reply).toMatch(/removido/i);
    expect(store.isBlacklisted("5547933840511@s.whatsapp.net")).toBe(false);
    expect((await commands.handleCommand("/blacklist-remove 888777666555@lid", makeCtx())).reply).toMatch(/removido/i);
    expect(store.isBlacklisted("888777666555@lid")).toBe(false);

    store.blacklistLid("111222333444@lid", "Maria");
    const byName = (await commands.handleCommand("/blacklist-remove maria", makeCtx())).reply ?? "";
    expect(byName).toMatch(/removido/i);
    expect(store.isBlacklisted("111222333444@lid")).toBe(false);
  });

  it("/blacklist-remove com nome ambíguo lista candidatos e não remove; inexistente → não encontrado", async () => {
    store.blacklistLid("111111111111@lid", "Maria");
    store.blacklistLid("222222222222@lid", "MARIA"); // mesmo nome, case diferente
    const reply = (await commands.handleCommand("/blacklist-remove Maria", makeCtx())).reply ?? "";
    expect(reply).toMatch(/vários|especifique/i);
    expect(reply).toContain("111111111111@lid");
    expect(reply).toContain("222222222222@lid");
    expect(store.listBlacklist()).toHaveLength(2);

    const none = (await commands.handleCommand("/blacklist-remove 5550009999", makeCtx())).reply ?? "";
    expect(none.toLowerCase()).toContain("não encontrado");
  });

  it("/help contém os 3 comandos de blacklist", async () => {
    const help = (await commands.handleCommand("/help", makeCtx())).reply ?? "";
    expect(help).toContain("/blacklist");
    expect(help).toContain("/blacklist-add");
    expect(help).toContain("/blacklist-remove");
  });

  it("não-dono não executa nada", async () => {
    const r = (await commands.handleCommand("/blacklist-add 5547933840511", makeCtx({ isOwner: false }))).reply ?? "";
    expect(r).toMatch(/Apenas o dono/);
    expect(store.listBlacklist()).toHaveLength(0);
  });
});

describe("access default 'chat' e promoção (feat/lid-autochat S6)", () => {
  let store: BridgeStore;
  let commands: AdminCommands;
  let waha: CommandsWaha;

  beforeEach(() => {
    const dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-s6-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    waha = { listChats: async () => [] };
    commands = new AdminCommands({ store, waha, config: fakeConfig });
  });
  afterEach(() => {
    store.close();
  });

  it("novo /add-chat nasce 'chat'; re-add de chat existente PRESERVA o access", async () => {
    await commands.handleCommand("/add-chat 47 93384-0511 Eduarda", makeCtx());
    expect(store.getChatAccess("5547933840511@s.whatsapp.net")).toBe("chat");
    // re-add (idempotente no fluxo) não rebaixa um chat promovido
    store.setChatAccess("5547933840511@s.whatsapp.net", "full");
    await commands.handleCommand("/add-chat 47 93384-0511 Eduarda", makeCtx());
    expect(store.getChatAccess("5547933840511@s.whatsapp.net")).toBe("full");
  });

  it("promoção manual: /chat allow X completo → full; /chat allow X conversar → chat", async () => {
    await commands.handleCommand("/add-chat 47 93384-0511", makeCtx());
    const jid = "5547933840511@s.whatsapp.net";
    const auto = makeCtx({ isAutoChat: true });
    expect((await commands.handleCommand(`/chat allow ${jid} completo`, auto)).reply).toContain("conversar + executar");
    expect(store.getChatAccess(jid)).toBe("full");
    expect((await commands.handleCommand(`/chat allow ${jid} conversar`, auto)).reply).toContain("conversar");
    expect(store.getChatAccess(jid)).toBe("chat");
  });

  it("/chat allow com alvo POR NOME inexistente → uso/erro claro, sem criar chat fantasma (JID/número segue o upsert pré-existente do /chat allow)", async () => {
    const r = (await commands.handleCommand("/chat allow Fantasma Inexistente completo", makeCtx({ isAutoChat: true }))).reply ?? "";
    expect(store.listAuthorizedChats()).toHaveLength(0);
    expect(r).toMatch(/Uso/i);
  });

  it("grupo-alvo legado (addGroup) permanece 'full'; help traz a nota de access 'chat'", async () => {
    store.addGroup("1203630@g.us", "IA");
    expect(store.getChatAccess("1203630@g.us")).toBe("full");
    const help = (await commands.handleCommand("/help", makeCtx())).reply ?? "";
    expect(help).toContain("access 'chat'");
    expect(help).toContain("/chat allow");
  });
});
