import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import Database from "better-sqlite3";

import { BridgeStore, globMatches, MAX_MESSAGE_LOG_TEXT } from "../src/store.js";

describe("globMatches", () => {
  it('"git status*" casa "git status" e "git status -s", não "git commit"', () => {
    expect(globMatches("git status*", "git status")).toBe(true);
    expect(globMatches("git status*", "git status -s")).toBe(true);
    expect(globMatches("git status*", "git commit")).toBe(false);
  });

  it("* sozinho casa tudo; sem * é exato; * no meio também funciona", () => {
    expect(globMatches("*", "qualquer coisa")).toBe(true);
    expect(globMatches("npm install", "npm install")).toBe(true);
    expect(globMatches("npm install", "npm uninstall")).toBe(false);
    expect(globMatches("npm *", "npm install")).toBe(true);
    expect(globMatches("rm -rf *", "rm -rf /tmp/x")).toBe(true);
    expect(globMatches("rm -rf *", "rm -rf")).toBe(false);
  });
});

describe("BridgeStore", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("cria schema de forma idempotente (reabrir não quebra)", () => {
    store.addAlwaysRule("bash", "git *");
    const reopened = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    expect(reopened.listAlwaysRules()).toEqual([{ tool: "bash", pattern: "git *" }]);
    reopened.close();
  });

  it("findChatBySessionID: reverse lookup sessionID → chatJid (background result)", () => {
    store.upsertSession("jid@g.us", "ses_1");
    expect(store.findChatBySessionID("ses_1")).toBe("jid@g.us");
    expect(store.findChatBySessionID("ses_desconhecida")).toBeUndefined();
  });

  it("findChatBySessionID: múltiplas rows com a mesma sessionID → última row", () => {
    store.upsertSession("jid_antigo@g.us", "ses_x");
    store.upsertSession("jid_novo@g.us", "ses_x");
    expect(store.findChatBySessionID("ses_x")).toBe("jid_novo@g.us");
  });

  it("regras SEMPRE: add/list/remove por tool e pattern", () => {
    store.addAlwaysRule("bash", "git *");
    store.addAlwaysRule("bash", "npm test");
    store.addAlwaysRule("fs", "*");
    expect(store.listAlwaysRules()).toHaveLength(3);
    expect(store.listAlwaysRules("bash")).toEqual([
      { tool: "bash", pattern: "git *" },
      { tool: "bash", pattern: "npm test" },
    ]);
    expect(store.removeAlwaysRule("bash", "npm test")).toBe(1);
    expect(store.listAlwaysRules("bash")).toEqual([{ tool: "bash", pattern: "git *" }]);
    expect(store.removeAlwaysRule("fs")).toBe(1);
    expect(store.listAlwaysRules()).toHaveLength(1);
    // re-add é idempotente
    store.addAlwaysRule("bash", "git *");
    expect(store.listAlwaysRules()).toHaveLength(1);
  });

  it("findAlwaysRule: hit e miss", () => {
    store.addAlwaysRule("bash", "git status*");
    expect(store.findAlwaysRule("bash", "git status")).toEqual({
      tool: "bash",
      pattern: "git status*",
    });
    expect(store.findAlwaysRule("bash", "git status -s")).toEqual({
      tool: "bash",
      pattern: "git status*",
    });
    expect(store.findAlwaysRule("bash", "git commit")).toBeUndefined();
    expect(store.findAlwaysRule("fs", "git status")).toBeUndefined(); // outra tool
    store.addAlwaysRule("fs", "*");
    expect(store.findAlwaysRule("fs", "ls -la")).toEqual({ tool: "fs", pattern: "*" });
  });

  it("sessões: upsert insere e atualiza (get/byChatJid)", () => {
    expect(store.getSession("120363@g.us")).toBeNull();
    store.upsertSession("120363@g.us", "ses_1");
    expect(store.byChatJid("120363@g.us")).toMatchObject({
      chatJid: "120363@g.us",
      sessionId: "ses_1",
    });
    store.upsertSession("120363@g.us", "ses_2");
    const row = store.getSession("120363@g.us");
    expect(row?.sessionId).toBe("ses_2");
    expect(row?.updatedAt).toBeGreaterThan(0);
    expect(store.getSession("outro@g.us")).toBeNull();
  });
});

// ---- ciclo 2: owners e chats ----
describe("BridgeStore owners/chats (ciclo 2)", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-c2-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("owners: add/list/remove e add duplicado idempotente", () => {
    store.addOwner("5599999999999@s.whatsapp.net");
    store.addOwner("5599999999999@s.whatsapp.net"); // duplicado — não duplica
    store.addOwner("123456789@lid");
    expect(store.listOwners()).toEqual(["5599999999999@s.whatsapp.net", "123456789@lid"]);
    expect(store.removeOwner("123456789@lid")).toBe(true);
    expect(store.removeOwner("123456789@lid")).toBe(false); // já não existe
    expect(store.listOwners()).toEqual(["5599999999999@s.whatsapp.net"]);
  });

  it("seed: owners vazia popula do seedOwners; banco existente não re-semeia", () => {
    const seeded = new BridgeStore(path.join(dir, "seed.sqlite3"), {
      seedOwners: ["5511999999999@s.whatsapp.net"],
    });
    expect(seeded.listOwners()).toEqual(["5511999999999@s.whatsapp.net"]);
    seeded.addOwner("novo@lid");
    seeded.close();
    // reabrir com o mesmo seed NÃO duplica nem sobrescreve adds posteriores
    const reopened = new BridgeStore(path.join(dir, "seed.sqlite3"), {
      seedOwners: ["5511999999999@s.whatsapp.net", "outro@s.whatsapp.net"],
    });
    expect(reopened.listOwners()).toEqual(["5511999999999@s.whatsapp.net", "novo@lid"]);
    reopened.close();
  });

  it("chats: addChat/addGroup/listChats/removeChat com kind e name", () => {
    store.addChat("5511888888888@s.whatsapp.net", "Contato Teste");
    store.addGroup("120363@g.us", "IA");
    expect(store.listChats()).toEqual([
      { chatJid: "5511888888888@s.whatsapp.net", kind: "chat", name: "Contato Teste" },
      { chatJid: "120363@g.us", kind: "group", name: "IA" },
    ]);
    // sem nome é aceito (chat)
    store.addChat("5511777@s.whatsapp.net");
    expect(store.listChats()[2]).toEqual({ chatJid: "5511777@s.whatsapp.net", kind: "chat" });
    // re-add é idempotente (upsert)
    store.addChat("5511888888888@s.whatsapp.net", "Contato Teste 2");
    expect(store.listChats()).toHaveLength(3);
    expect(store.removeChat("5511777@s.whatsapp.net")).toBe(true);
    expect(store.removeChat("5511777@s.whatsapp.net")).toBe(false);
    expect(store.listChats()).toHaveLength(2);
  });

  it("listSessions e listRecentAlwaysRules (mais recentes primeiro)", () => {
    store.upsertSession("c1@g.us", "ses-1");
    store.upsertSession("c2@s.whatsapp.net", "ses-2");
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["ses-1", "ses-2"]);
    store.addAlwaysRule("bash", "git *");
    store.addAlwaysRule("bash", "npm test");
    store.addAlwaysRule("fs", "*");
    expect(store.listRecentAlwaysRules(2)).toEqual([
      { tool: "fs", pattern: "*" },
      { tool: "bash", pattern: "npm test" },
    ]);
    expect(store.listRecentAlwaysRules()).toHaveLength(3);
  });
});

describe("BridgeStore deleteSession (/reload)", () => {
  it("remove sessão existente → true; inexistente → false; getSession null após delete", () => {
    const store = new BridgeStore(path.join(mkdtempSync(path.join(tmpdir(), "wa-store-del-")), "bridge.sqlite3"));
    try {
      store.upsertSession("c-del@s.whatsapp.net", "ses-del");
      expect(store.getSession("c-del@s.whatsapp.net")?.sessionId).toBe("ses-del");
      expect(store.deleteSession("c-del@s.whatsapp.net")).toBe(true);
      expect(store.getSession("c-del@s.whatsapp.net")).toBeNull();
      // idempotente: segunda remoção não encontra nada
      expect(store.deleteSession("c-del@s.whatsapp.net")).toBe(false);
    } finally {
      store.close();
    }
  });
});

// ---- log de mensagens (rag-historico, W5) ----
describe("BridgeStore.logMessage / listMessages", () => {
  it("grava e lê mensagem inbound com session_id e media_metadata JSON", () => {
    const store = new BridgeStore(path.join(mkdtempSync(path.join(tmpdir(), "wa-store-log-")), "b.sqlite3"));
    const row = store.logMessage({
      direction: "inbound",
      chat: "1203630@g.us",
      sender: "5599@s.whatsapp.net",
      text: "oi bot",
      timestamp: 1700000000000,
      sessionId: "ses_abc",
      mediaMetadata: { mimetype: "image/jpeg", size: 1024 },
    });
    expect(row.id).toBeGreaterThan(0);
    const list = store.listMessages();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: row.id,
      timestamp: 1700000000000,
      direction: "inbound",
      sender: "5599@s.whatsapp.net",
      chat: "1203630@g.us",
      text: "oi bot",
      sessionId: "ses_abc",
      mediaMetadata: { mimetype: "image/jpeg", size: 1024 },
    });
    store.close();
  });

  it("grava outbound sem sender/session/media (campos nulos) e ordena por id desc", () => {
    const store = new BridgeStore(path.join(mkdtempSync(path.join(tmpdir(), "wa-store-log-")), "b.sqlite3"));
    store.logMessage({ direction: "inbound", chat: "c1", text: "a" });
    store.logMessage({ direction: "outbound", chat: "c1", text: "b", sessionId: "ses_1" });
    const list = store.listMessages();
    expect(list.map((m) => m.direction)).toEqual(["outbound", "inbound"]);
    expect(list[0]).toMatchObject({ text: "b", sessionId: "ses_1" });
    expect(list[1]).not.toHaveProperty("sender");
    expect(list[1]).not.toHaveProperty("mediaMetadata");
    store.close();
  });

  it("timestamp default é agora e texto gigante é truncado", () => {
    const store = new BridgeStore(path.join(mkdtempSync(path.join(tmpdir(), "wa-store-log-")), "b.sqlite3"));
    const before = Date.now();
    const row = store.logMessage({
      direction: "inbound",
      chat: "c",
      text: "x".repeat(MAX_MESSAGE_LOG_TEXT + 10),
    });
    expect(row.timestamp).toBeGreaterThanOrEqual(before);
    expect(store.listMessages()[0]!.text.length).toBe(MAX_MESSAGE_LOG_TEXT);
    store.close();
  });

  it("tabela sobrevive a reabertura do banco (CREATE IF NOT EXISTS)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "store-log-"));
    const dbPath = path.join(dir, "b.sqlite3");
    const a = new BridgeStore(dbPath);
    a.logMessage({ direction: "outbound", chat: "c", text: "persistido" });
    a.close();
    const b = new BridgeStore(dbPath);
    expect(b.listMessages()).toHaveLength(1);
    expect(b.listMessages()[0]!.text).toBe("persistido");
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---- feat/auto-chat-modes: modos, acesso por chat e auditoria ----

describe("BridgeStore modos/acesso/auditoria (auto-chat-modes)", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-modes-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("migração em DB legado (chats sem coluna access) preserva chats registrados e dados", () => {
    store.close();
    // Cria DB com schema ANTIGO (sem access, sem bot_config/config_audit)
    // em arquivo NOVO (o do beforeEach já tem o schema atual).
    const legacyPath = path.join(dir, "legacy.sqlite3");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE always_rules (tool TEXT NOT NULL, pattern TEXT NOT NULL, PRIMARY KEY (tool, pattern));
      CREATE TABLE sessions (chat_jid TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE owners (jid TEXT PRIMARY KEY);
      CREATE TABLE chats (chat_jid TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT);
      INSERT INTO chats (chat_jid, kind, name) VALUES ('5511999@s.whatsapp.net', 'chat', 'Amigo');
      INSERT INTO chats (chat_jid, kind, name) VALUES ('grupo@g.us', 'group', 'Turma');
      INSERT INTO owners (jid) VALUES ('5511888@s.whatsapp.net');
      INSERT INTO always_rules (tool, pattern) VALUES ('bash', 'git *');
    `);
    legacy.close();

    const migrated = new BridgeStore(legacyPath);
    expect(migrated.listChats()).toEqual([
      { chatJid: "5511999@s.whatsapp.net", kind: "chat", name: "Amigo" },
      { chatJid: "grupo@g.us", kind: "group", name: "Turma" },
    ]);
    // Decisão da integração: chats LEGADOS migram com access 'full' — mantém
    // o comportamento pré-auto-chat (dono conversa livre + PERMISSION_MODE).
    expect(migrated.getChatAccess("5511999@s.whatsapp.net")).toBe("full");
    expect(migrated.getChatAccess("grupo@g.us")).toBe("full");
    expect(migrated.listOwners()).toEqual(["5511888@s.whatsapp.net"]);
    expect(migrated.listAlwaysRules()).toEqual([{ tool: "bash", pattern: "git *" }]);
    migrated.close();
  });

  it("migração é idempotente (reabrir DB já migrado não falha nem duplica)", () => {
    const reopened = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    expect(reopened.getMode()).toBe("restricted");
    reopened.close();
  });

  it("getMode default 'restricted' em banco novo; setMode persiste", () => {
    expect(store.getMode()).toBe("restricted");
    store.setMode("autonomous");
    expect(store.getMode()).toBe("autonomous");
    const reopened = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    expect(reopened.getMode()).toBe("autonomous");
    reopened.close();
  });

  it("getChatAccess: undefined para chat não registrado; /add-chat registra com 'chat' (S6)", () => {
    expect(store.getChatAccess("5555@s.whatsapp.net")).toBeUndefined();
    store.addChat("5555@s.whatsapp.net", "Alguém");
    // S6 (feat/lid-autochat): /add-chat nasce com access 'chat' (sem execução);
    // promoção para 'full' é EXPLÍCITA via /chat allow.
    expect(store.getChatAccess("5555@s.whatsapp.net")).toBe("chat");
    // setChatAccess (novo path, /chat allow) cria com o nível escolhido.
    store.setChatAccess("6666@s.whatsapp.net", "chat");
    expect(store.getChatAccess("6666@s.whatsapp.net")).toBe("chat");
  });

  it("setChatAccess: em chat registrado altera só o access, preserva kind/name", () => {
    store.addChat("5555@s.whatsapp.net", "Alguém");
    store.setChatAccess("5555@s.whatsapp.net", "full");
    expect(store.getChatAccess("5555@s.whatsapp.net")).toBe("full");
    expect(store.listChats()).toEqual([
      { chatJid: "5555@s.whatsapp.net", kind: "chat", name: "Alguém" },
    ]);
  });

  it("setChatAccess é UPSERT: /chat allow de número novo cria o chat (kind 'chat')", () => {
    // Contrato contracts-auto-chat.md ("upsert; existe p/ chats registrados"):
    // /chat allow <número-novo> precisa autorizar chat ainda não registrado.
    store.setChatAccess("9999@s.whatsapp.net", "full");
    expect(store.getChatAccess("9999@s.whatsapp.net")).toBe("full");
    expect(store.listChats()).toEqual([
      { chatJid: "9999@s.whatsapp.net", kind: "chat", name: undefined },
    ]);
    // idempotente: repetir não duplica
    store.setChatAccess("9999@s.whatsapp.net", "chat");
    expect(store.getChatAccess("9999@s.whatsapp.net")).toBe("chat");
    expect(store.listChats()).toHaveLength(1);
  });

  it("removeChatAccess (deny): DELETE da linha — chat volta a não existir na config", () => {
    store.addChat("5555@s.whatsapp.net", "Alguém");
    store.setChatAccess("5555@s.whatsapp.net", "full");
    expect(store.removeChatAccess("5555@s.whatsapp.net")).toBe(true);
    expect(store.getChatAccess("5555@s.whatsapp.net")).toBeUndefined();
    expect(store.listChats()).toHaveLength(0);
    // inexistente: false, sem erro
    expect(store.removeChatAccess("5555@s.whatsapp.net")).toBe(false);
    // upsert-criado também é removível
    store.setChatAccess("7777@s.whatsapp.net", "chat");
    store.removeChatAccess("7777@s.whatsapp.net");
    expect(store.getChatAccess("7777@s.whatsapp.net")).toBeUndefined();
  });

  it("listAuthorizedChats lista chats registrados com kind, name e access", () => {
    store.addChat("5555@s.whatsapp.net", "Alguém"); // S6: novo registro nasce 'chat'
    store.addGroup("grupo@g.us", "Turma"); // grupo-alvo legado → SEMPRE 'full'
    store.setChatAccess("6666@s.whatsapp.net", "full"); // promoção manual (/chat allow)
    expect(store.listAuthorizedChats()).toEqual([
      { chatJid: "5555@s.whatsapp.net", kind: "chat", name: "Alguém", access: "chat" },
      { chatJid: "grupo@g.us", kind: "group", name: "Turma", access: "full" },
      { chatJid: "6666@s.whatsapp.net", kind: "chat", access: "full" },
    ]);
  });

  it("admins: add/remove idempotente, jids normalizados para user part", () => {
    store.addAdmin("5511999@s.whatsapp.net");
    store.addAdmin("5511999@s.whatsapp.net"); // duplicado
    store.addAdmin("5511999:33@s.whatsapp.net"); // variante de device → mesmo user part
    expect(store.listAdmins()).toEqual(["5511999"]);
    store.addAdmin("777@lid");
    expect(store.listAdmins().sort()).toEqual(["5511999", "777"]);
    store.removeAdmin("5511999");
    store.removeAdmin("5511999"); // inexistente de novo: sem erro
    expect(store.listAdmins()).toEqual(["777"]);
    store.removeAdmin("não-existe");
    expect(store.listAdmins()).toEqual(["777"]);
  });

  it("auditoria: logConfigChange grava ts/actor_jid/action/detail; listConfigAudit mais novo primeiro com limit", () => {
    store.logConfigChange("5511888@s.whatsapp.net", "chat.allow", "5555@s.whatsapp.net access=chat");
    store.logConfigChange("5511888@s.whatsapp.net", "mode.change", "autonomous");
    const all = store.listConfigAudit();
    expect(all).toHaveLength(2);
    expect(all[0].action).toBe("mode.change"); // mais novo primeiro
    expect(all[1].action).toBe("chat.allow");
    expect(all[0].actorJid).toBe("5511888");
    expect(all[0].detail).toBe("autonomous");
    expect(typeof all[0].ts).toBe("number");
    expect(store.listConfigAudit(1)).toHaveLength(1);
    expect(store.listConfigAudit(1)[0].action).toBe("mode.change");
  });

  it("restart: reabrir store preserva modo, acessos, admins e auditoria", () => {
    store.setMode("autonomous");
    store.addChat("5555@s.whatsapp.net", "Alguém");
    store.setChatAccess("5555@s.whatsapp.net", "full");
    store.addAdmin("777@lid");
    store.logConfigChange("5511888@s.whatsapp.net", "admin.allow", "777");
    store.close();

    const reopened = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    expect(reopened.getMode()).toBe("autonomous");
    expect(reopened.getChatAccess("5555@s.whatsapp.net")).toBe("full");
    expect(reopened.listAdmins()).toEqual(["777"]);
    expect(reopened.listConfigAudit()).toHaveLength(1);
    reopened.close();
  });
});

describe("blacklist LID (feat/lid-autochat, S1)", () => {
  it("blacklistLid + isBlacklisted + listBlacklist/removeBlacklist, persiste entre instâncias", () => {
    const dbPath = path.join(tmpdir(), "wa-bridge-blacklist-test.sqlite3");
    rmSync(dbPath, { force: true });
    const store = new BridgeStore(dbPath);
    expect(store.isBlacklisted("195357208219716@lid")).toBe(false);
    store.blacklistLid("195357208219716@lid", "Eduarda");
    store.blacklistLid("999999999999@lid");
    expect(store.isBlacklisted("195357208219716@lid")).toBe(true);
    expect(store.isBlacklisted("999999999999@lid")).toBe(true);
    // idempotente: re-add não duplica nem apaga o nome existente
    store.blacklistLid("195357208219716@lid");
    expect(store.listBlacklist()).toEqual([
      { chatJid: "195357208219716@lid", name: "Eduarda" },
      { chatJid: "999999999999@lid" },
    ]);
    store.close();
    // persistência: nova instância no mesmo arquivo
    const store2 = new BridgeStore(dbPath);
    expect(store2.isBlacklisted("195357208219716@lid")).toBe(true);
    expect(store2.listBlacklist()).toHaveLength(2);
    // remove
    expect(store2.removeBlacklist("195357208219716@lid")).toBe(true);
    expect(store2.removeBlacklist("195357208219716@lid")).toBe(false);
    expect(store2.isBlacklisted("195357208219716@lid")).toBe(false);
    expect(store2.isBlacklisted("999999999999@lid")).toBe(true);
    store2.close();
  });
});

describe("BridgeStore.getChatName (feat/prompt-interlocutor T1)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "store-getchatname-test-"));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("retorna o nome do chat registrado", () => {
    const store = new BridgeStore(path.join(tmpDir, "store.sqlite3"));
    store.addChat("5511999999999@s.whatsapp.net", "Eduarda");
    expect(store.getChatName("5511999999999@s.whatsapp.net")).toBe("Eduarda");
    store.close();
  });

  it("retorna undefined para chat desconhecido, sem nome ou nome vazio", () => {
    const store = new BridgeStore(path.join(tmpDir, "store.sqlite3"));
    expect(store.getChatName("111@s.whatsapp.net")).toBe(undefined);
    store.addChat("222@s.whatsapp.net"); // sem nome
    expect(store.getChatName("222@s.whatsapp.net")).toBe(undefined);
    store.addChat("333@s.whatsapp.net", "   "); // nome em branco → defensivo
    expect(store.getChatName("333@s.whatsapp.net")).toBe(undefined);
    store.close();
  });

  it("re-add com outro nome atualiza a leitura (leitura na hora do envio)", () => {
    const store = new BridgeStore(path.join(tmpDir, "store.sqlite3"));
    store.addChat("5511999999999@s.whatsapp.net", "Eduarda");
    store.addChat("5511999999999@s.whatsapp.net", "Eduarda Souza");
    expect(store.getChatName("5511999999999@s.whatsapp.net")).toBe("Eduarda Souza");
    store.close();
  });
});
