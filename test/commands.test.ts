import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AdminCommands,
  normalizeJidInput,
  normalizePhoneNumber,
  type CommandContext,
  type CommandsWaha,
} from "../src/commands.js";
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

describe("normalizeJidInput", () => {
  it("número puro vira @s.whatsapp.net; com @ volta como veio; lixo vira null", () => {
    expect(normalizeJidInput("5511888888888")).toBe("5511888888888@s.whatsapp.net");
    expect(normalizeJidInput("5511888888888@lid")).toBe("5511888888888@lid");
    expect(normalizeJidInput("120363@g.us")).toBe("120363@g.us");
    expect(normalizeJidInput("5511 @s.whatsapp.net")).toBe("5511@s.whatsapp.net");
    expect(normalizeJidInput("Grupo IA")).toBeNull();
    expect(normalizeJidInput("")).toBeNull();
  });
});

describe("normalizePhoneNumber", () => {
  it("normaliza DDD+número para +55 e aceita formatos com espaços/parênteses/traço", () => {
    expect(normalizePhoneNumber("47 93384-0511")).toBe("5547933840511");
    expect(normalizePhoneNumber("(47) 93384-0511")).toBe("5547933840511");
    expect(normalizePhoneNumber("+55 47 93384-0511")).toBe("5547933840511");
    expect(normalizePhoneNumber("5547933840511")).toBe("5547933840511");
  });

  it("rejeita número incompleto/inválido (não inventa JID curto)", () => {
    expect(normalizePhoneNumber("47")).toBeNull();
    expect(normalizePhoneNumber("93384-0511")).toBeNull();
    expect(normalizePhoneNumber("Eduarda")).toBeNull();
    expect(normalizePhoneNumber("+55 47 933")).toBeNull();
    expect(normalizePhoneNumber("")).toBeNull();
  });
});

describe("AdminCommands", () => {
  let dir: string;
  let store: BridgeStore;
  let commands: AdminCommands;
  let groups: Array<{ jid: string; name: string }>;
  let waha: CommandsWaha;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-cmd-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    groups = [
      { jid: "1203630@g.us", name: "IA" },
      { jid: "1203631@g.us", name: "Família" },
    ];
    waha = {
      listChats: async () => [
        { jid: "5511777777777@s.whatsapp.net", name: "Maria" },
        ...groups,
      ],
    };
    commands = new AdminCommands({ store, waha, config: fakeConfig });
    store.addOwner("5511999999999@s.whatsapp.net");
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("não-dono é bloqueado SEM executar nada (segurança)", async () => {
    const before = store.listOwners();
    const res = await commands.handleCommand("/add-owner 5511", makeCtx({ isOwner: false }));
    expect(res).toEqual({ handled: true, reply: "Apenas o dono pode usar comandos." });
    expect(store.listOwners()).toEqual(before); // nada executado
    // texto sem "/" não é comando
    expect(await commands.handleCommand("bom dia", makeCtx({ isOwner: false }))).toEqual({ handled: false });
  });

  it("/owners, /add-owner e /remove-owner", async () => {
    expect((await commands.handleCommand("/owners", makeCtx())).reply).toContain("5511999999999@s.whatsapp.net");
    const added = await commands.handleCommand("/add-owner 123456789@lid", makeCtx());
    expect(added.reply).toContain("123456789@lid");
    // duplicado
    expect((await commands.handleCommand("/add-owner 123456789@lid", makeCtx())).reply).toContain("já está");
    // número puro normaliza
    await commands.handleCommand("/add-owner 55118888", makeCtx());
    expect(store.listOwners()).toContain("55118888@s.whatsapp.net");
    const removed = await commands.handleCommand("/remove-owner 123456789@lid", makeCtx());
    expect(removed.reply).toContain("removido");
    // inexistente
    expect((await commands.handleCommand("/remove-owner 999@lid", makeCtx())).reply).toContain("não existe");
  });

  it("não permite remover o ÚLTIMO owner", async () => {
    const res = await commands.handleCommand("/remove-owner 5511999999999@s.whatsapp.net", makeCtx());
    expect(res.reply).toContain("último dono");
    expect(store.listOwners()).toEqual(["5511999999999@s.whatsapp.net"]);
  });

  it("/chats, /add-chat e /remove-chat (por número ou nome)", async () => {
    await commands.handleCommand("/add-chat 5511888888888 Contato Teste", makeCtx());
    expect(store.listChats()).toEqual([
      { chatJid: "5511888888888@s.whatsapp.net", kind: "chat", name: "Contato Teste" },
      { chatJid: "5511888888888@c.us", kind: "chat", name: "Contato Teste" },
    ]);
    // re-add rejeita (todas as formas já registradas)
    const reAdd = await commands.handleCommand("/add-chat 5511888888888", makeCtx());
    expect(reAdd.reply).toContain("já está");
    expect(store.listChats()).toHaveLength(2); // não duplica
    expect((await commands.handleCommand("/chats", makeCtx())).reply).toContain("5511888888888@s.whatsapp.net");
    // remove por nome (case-insensitive) remove TODAS as formas
    expect((await commands.handleCommand("/remove-chat contato teste", makeCtx())).reply).toContain("removido");
    expect(store.listChats()).toEqual([]);
    // remove por número puro (user part) remove as duas formas PN
    await commands.handleCommand("/add-chat 5511777777777", makeCtx());
    expect((await commands.handleCommand("/remove-chat 5511777777777", makeCtx())).reply).toContain("removido");
    expect(store.listChats()).toEqual([]);
    // inexistente
    expect((await commands.handleCommand("/remove-chat fantasma", makeCtx())).reply).toContain("não encontrado");
  });

  it("/add-chat com número formatado resolve LID no WAHA e registra PN + @c.us + LID", async () => {
    const seen: string[] = [];
    waha.findLidsByPhone = async (phone) => {
      seen.push(phone);
      return phone === "5547933840511" ? ["195357208219716@lid"] : [];
    };
    const res = await commands.handleCommand("/add-chat 47 93384-0511 Eduarda", makeCtx());
    expect(seen).toEqual(["5547933840511"]); // DDD 47 + número → +55 47 ...
    expect(res.reply).toContain("5547933840511@s.whatsapp.net");
    expect(res.reply).toContain("195357208219716@lid");
    expect(store.listChats()).toEqual([
      { chatJid: "5547933840511@s.whatsapp.net", kind: "chat", name: "Eduarda" },
      { chatJid: "5547933840511@c.us", kind: "chat", name: "Eduarda" },
      { chatJid: "195357208219716@lid", kind: "chat", name: "Eduarda" },
    ]);
    for (const jid of [
      "5547933840511@s.whatsapp.net",
      "5547933840511@c.us",
      "195357208219716@lid",
    ]) {
      // S6: novos registros nascem com access 'chat' (sem execução).
      expect(store.getChatAccess(jid)).toBe("chat");
    }
  });

  it("/add-chat rejeita número incompleto com erro claro e não grava JID falso", async () => {
    waha.findLidsByPhone = async () => [];
    const res = await commands.handleCommand("/add-chat 47 Eduarda", makeCtx());
    expect(res.reply).toContain("incompleto");
    expect(res.reply).toContain("DDI + DDD + número");
    expect(store.listChats()).toEqual([]);
  });

  it("/add-chat degrada se resolução de LID falhar: registra PN e avisa", async () => {
    waha.findLidsByPhone = async () => {
      throw new Error("WAHA fora");
    };
    const res = await commands.handleCommand("/add-chat 47 93384-0511 Eduarda", makeCtx());
    expect(res.reply).toContain("Aviso");
    expect(res.reply).toContain("WAHA fora");
    expect(store.listChats().map((c) => c.chatJid)).toEqual([
      "5547933840511@s.whatsapp.net",
      "5547933840511@c.us",
    ]);
  });

  it("/remove-chat remove todas as formas da persona por número e por JID", async () => {
    waha.findLidsByPhone = async (phone) =>
      phone === "5547933840511" ? ["195357208219716@lid"] : [];
    const ctx = makeCtx();

    // por número formatado (DDD + número, com espaços/traço)
    await commands.handleCommand("/add-chat 47 93384-0511 Eduarda", ctx);
    expect(store.listChats()).toHaveLength(3);
    const byNumber = await commands.handleCommand("/remove-chat 47 93384-0511", ctx);
    expect(byNumber.reply).toContain("removido");
    expect(store.listChats()).toEqual([]);

    // por JID LID: remove também as formas PN da mesma persona
    await commands.handleCommand("/add-chat 47 93384-0511 Eduarda", ctx);
    const byLid = await commands.handleCommand("/remove-chat 195357208219716@lid", ctx);
    expect(byLid.reply).toContain("removido");
    expect(store.listChats()).toEqual([]);
  });

  it("/groups lista grupos do WAHA; /add-group casa nome e registra como group", async () => {
    const listed = await commands.handleCommand("/groups", makeCtx());
    expect(listed.reply).toContain("IA");
    expect(listed.reply).toContain("Família");
    const added = await commands.handleCommand("/add-group IA", makeCtx());
    expect(added.reply).toContain("registrado");
    expect(store.listChats()).toEqual([{ chatJid: "1203630@g.us", kind: "group", name: "IA" }]);
    // re-add rejeita
    expect((await commands.handleCommand("/add-group IA", makeCtx())).reply).toContain("já está");
    // inexistente
    expect((await commands.handleCommand("/add-group Trabalho", makeCtx())).reply).toContain("não encontrado");
    // remove-group
    expect((await commands.handleCommand("/remove-group IA", makeCtx())).reply).toContain("removido");
    expect(store.listChats()).toEqual([]);
  });

  it("/status mostra WAHA + sessões + owners/chats", async () => {
    store.upsertSession("1203630@g.us", "ses-1");
    await commands.handleCommand("/add-chat 5511888888888", makeCtx());
    const res = await commands.handleCommand("/status", makeCtx());
    expect(res.reply).toContain("WAHA: ok");
    expect(res.reply).toContain("Sessões OpenCode: 1");
    expect(res.reply).toContain("Owners: 1");
    expect(res.reply).toContain("Chats registrados: 2");
    // WAHA fora do ar: status não explode
    waha.listChats = async () => {
      throw new Error("boom");
    };
    const down = await commands.handleCommand("/status", makeCtx());
    expect(down.reply).toContain("inacessível");
  });

  it("/permissions lista TODAS as regras SEMPRE; /revoke remove por padrão", async () => {
    store.addAlwaysRule("bash", "git *");
    store.addAlwaysRule("fs", "*");
    const listed = await commands.handleCommand("/permissions", makeCtx());
    expect(listed.reply).toContain("[bash] git *");
    expect(listed.reply).toContain("[fs] *");
    // /revoke com padrão (case-insensitive)
    expect((await commands.handleCommand("/revoke GIT *", makeCtx())).reply).toContain("revogada");
    expect(store.listAlwaysRules()).toEqual([{ tool: "fs", pattern: "*" }]);
    // /revoke sem padrão lista as 10 mais recentes
    const recent = await commands.handleCommand("/revoke", makeCtx());
    expect(recent.reply).toContain("Use /revoke");
    // padrão inexistente
    expect((await commands.handleCommand("/revoke npm *", makeCtx())).reply).toContain("Nenhuma regra");
  });

  it("/help e comando desconhecido", async () => {
    expect((await commands.handleCommand("/help", makeCtx())).reply).toContain("/add-owner");
    expect((await commands.handleCommand("/foo", makeCtx())).reply).toContain("desconhecido");
  });
});

describe("AdminCommands /reload", () => {
  let dir: string;
  let store: BridgeStore;
  let calls: string[];
  let reloadSession: (chatJid: string) => Promise<string>;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-reload-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    store.addOwner("5511999999999@s.whatsapp.net");
    calls = [];
    reloadSession = async (chatJid) => {
      calls.push(chatJid);
      return "🔄 Sessão recarregada — próximo prompt abre contexto novo";
    };
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function make(deps: { reloadSession?: (chatJid: string) => Promise<string> } = {}) {
    return new AdminCommands({
      store,
      waha: { listChats: async () => [] },
      config: fakeConfig,
      reloadSession,
      ...deps,
    });
  }

  it("dono: executa reloadSession(chatJid) e devolve a confirmação", async () => {
    const res = await make().handleCommand("/reload", makeCtx());
    expect(calls).toEqual([makeCtx().chatJid]);
    expect(res).toEqual({ handled: true, reply: "🔄 Sessão recarregada — próximo prompt abre contexto novo" });
  });

  it("não-dono: DENIED_REPLY e reloadSession NÃO é chamada", async () => {
    const res = await make().handleCommand("/reload", makeCtx({ isOwner: false, senderJid: "777@lid" }));
    expect(res).toEqual({ handled: true, reply: "Apenas o dono pode usar comandos." });
    expect(calls).toEqual([]);
  });

  it("argumento extra é aceito e ignorado (mesmo comportamento)", async () => {
    const res = await make().handleCommand("/reload agora force", makeCtx());
    expect(calls).toEqual([makeCtx().chatJid]);
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("Sessão recarregada");
  });

  it("sem reloadSession nas deps: reply de erro claro (opcional-nullable)", async () => {
    const res = await make({ reloadSession: undefined }).handleCommand("/reload", makeCtx());
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("indisponível");
    expect(calls).toEqual([]);
  });

  it("reloadSession rejeita → reply de erro claro, sem crash", async () => {
    const res = await make({
      reloadSession: async () => {
        throw new Error("boom");
      },
    }).handleCommand("/reload", makeCtx());
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("Erro");
    expect(res.reply).toContain("boom");
  });

  it("/help lista /reload", async () => {
    const res = await make().handleCommand("/help", makeCtx());
    expect(res.reply).toContain("/reload");
  });
});

describe("AdminCommands /reset (global, self-chat do dono)", () => {
  let dir: string;
  let store: BridgeStore;
  let resetAllCalls: number;
  let resetAllSessions: () => Promise<number>;
  const SELF_JID = "5511999999999@s.whatsapp.net";

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-reset-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    store.addOwner("5511999999999@s.whatsapp.net");
    resetAllCalls = 0;
    resetAllSessions = async () => {
      resetAllCalls += 1;
      const n = store.listSessions().length;
      for (const row of store.listSessions()) store.deleteSession(row.chatJid);
      return n;
    };
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function make(
    deps: {
      resetAllSessions?: () => Promise<number>;
      isSelfChat?: (chatJid: string) => boolean;
    } = {},
  ) {
    return new AdminCommands({
      store,
      waha: { listChats: async () => [] },
      config: fakeConfig,
      resetAllSessions,
      isSelfChat: (jid) => jid === SELF_JID,
      ...deps,
    });
  }

  it("(a) dono no self-chat: derruba TODAS as sessões do store e responde com a contagem", async () => {
    store.upsertSession("111@s.whatsapp.net", "ses_a");
    store.upsertSession("222@s.whatsapp.net", "ses_b");
    const res = await make().handleCommand("/reset", makeCtx({ chatJid: SELF_JID, isAutoChat: true }));
    expect(resetAllCalls).toBe(1);
    expect(store.listSessions()).toEqual([]);
    expect(res).toEqual({ handled: true, reply: "2 sessões resetadas." });
  });

  it("(a2) dono no self-chat sem nenhuma sessão: resposta de vazio", async () => {
    const res = await make().handleCommand("/reset", makeCtx({ chatJid: SELF_JID, isAutoChat: true }));
    expect(resetAllCalls).toBe(1);
    expect(res).toEqual({ handled: true, reply: "Nenhuma sessão ativa para resetar." });
  });

  it("(b) dono em chat comum (não self-chat): recusa com mensagem de uso, resetAllSessions NÃO é chamada, sessões intactas", async () => {
    store.upsertSession("111@s.whatsapp.net", "ses_a");
    const res = await make().handleCommand("/reset", makeCtx({ chatJid: "111@s.whatsapp.net" }));
    expect(resetAllCalls).toBe(0);
    expect(store.listSessions()).toHaveLength(1);
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("self-chat");
    expect(res.reply).toContain("TODAS");
  });

  it("(c) não-dono (mesmo no self-chat): DENIED_REPLY padrão e nada é resetado", async () => {
    store.upsertSession("111@s.whatsapp.net", "ses_a");
    const res = await make().handleCommand("/reset", makeCtx({ chatJid: SELF_JID, senderJid: "777@lid", isOwner: false }));
    expect(res).toEqual({ handled: true, reply: "Apenas o dono pode usar comandos." });
    expect(resetAllCalls).toBe(0);
    expect(store.listSessions()).toHaveLength(1);
  });

  it("sem resetAllSessions/isSelfChat nas deps: reply de erro claro (opcional-nullable)", async () => {
    const res = await make({ resetAllSessions: undefined }).handleCommand("/reset", makeCtx({ chatJid: SELF_JID }));
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("indisponível");
    const res2 = await make({ isSelfChat: undefined }).handleCommand("/reset", makeCtx({ chatJid: SELF_JID }));
    expect(res2.handled).toBe(true);
    expect(res2.reply).toContain("indisponível");
  });

  it("resetAllSessions rejeita → reply de erro claro, sem crash", async () => {
    const res = await make({
      resetAllSessions: async () => {
        throw new Error("boom");
      },
    }).handleCommand("/reset", makeCtx({ chatJid: SELF_JID }));
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("Erro");
    expect(res.reply).toContain("boom");
  });

  it("(f) /help lista /reset com a semântica nova (global, self-chat)", async () => {
    const res = await make().handleCommand("/help", makeCtx());
    expect(res.reply).toContain("/reset — reseta todas as sessões (self-chat do dono)");
  });
});
