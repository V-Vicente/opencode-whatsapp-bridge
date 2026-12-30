// feat/lid-autochat (S3): auto-atendimento de chat @lid não autorizado.
// Caminhos: (1) PN registrado → chat do LID criado automaticamente e mensagem
// SEGUE; (2) PN não autorizado → blacklist persistente; (3) resolução falhou
// → descarte com log, SEM blacklist (retry após TTL). Regressão: JID
// autorizado nunca resolve; broadcast/status continua IGNORE_BROADCAST.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { BridgeStore } from "../src/store.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

const GROUP_JID = "1203630@g.us";
const BOT_JID = "5547933827298";
const EDUARDA_PN = "5547933820511";
const EDUARDA_LID = "195357208219716@lid";
const OUTRO_LID = "999999999999999@lid";

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };
}

function makeConfig() {
  return loadConfig({
    WAHA_API_KEY: "test-key",
    GROUP_JID: GROUP_JID,
    OWNER_JIDS: BOT_JID,
    PERMISSION_MODE: "ask",
    BOT_JID: BOT_JID,
    DB_PATH: "",
  });
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: "m1",
    chatJid: EDUARDA_LID,
    senderJid: EDUARDA_LID,
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeFakeOpencode(overrides: Partial<OpenCodeClient> = {}) {
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const opencode: OpenCodeClient = {
    async createSession() {
      return { sessionID: `sess-${prompts.length + 1}` };
    },
    // Responde na hora: a fila de prompts POR CHAT segura a próxima mensagem
    // enquanto a anterior está pendente — aqui não queremos esse acoplamento.
    async prompt(sessionID, parts) {
      prompts.push({ sessionID, text: parts.map((p) => p.text).join("") });
      return [{ type: "text", text: "resp" }];
    },
    ...overrides,
  };
  return { opencode, prompts };
}

describe("auto-atendimento LID no bridge (feat/lid-autochat)", () => {
  let tmpDir: string;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "lid-autochat-"));
    logger = makeLogger();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function makeAdapter(findPhoneByLid?: (lid: string) => Promise<string | undefined>) {
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {}),
      onMessage(cb: (m: InboundMessage) => void) {
        handler = cb;
      },
      ...(findPhoneByLid ? { findPhoneByLid: vi.fn(findPhoneByLid) } : {}),
    };
    return { adapter, feed: (m: InboundMessage) => handler?.(m), findPhoneByLid: adapter.findPhoneByLid };
  }

  function start(opts: {
    store: BridgeStore;
    adapter: ChannelAdapter;
    resolver?: (lid: string) => Promise<string | undefined>;
  }) {
    const { opencode, prompts } = makeFakeOpencode();
    startBridge({
      config: makeConfig(),
      store: opts.store,
      adapter: opts.adapter,
      opencode,
      logger,
    });
    return { opencode, prompts };
  }

  it("caminho 1: PN registrado → chat do LID criado com name/persona/access copiados e mensagem SEGUE; 2ª mensagem não resolve de novo", async () => {
    const dbPath = join(tmpDir, "bridge.sqlite3");
    const store = new BridgeStore(dbPath);
    store.addChat(`${EDUARDA_PN}@s.whatsapp.net`, "Eduarda", EDUARDA_PN);
    store.setChatAccess(`${EDUARDA_PN}@s.whatsapp.net`, "chat");
    const { adapter, feed, findPhoneByLid } = makeAdapter(async () => EDUARDA_PN);
    const { prompts } = start({ store, adapter });

    feed(msg({ id: "m1", text: "olá" }));
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    // Prompt ganha prefixo de interlocutor do chat registrado (feat/prompt-interlocutor)
    expect(prompts[0]).toMatchObject({ sessionID: "sess-1" });
    expect(prompts[0]?.text).toContain("olá");
    // chat do LID criado com name/persona/access copiados do chat do PN
    // S6: nasce 'chat' MESMO com o chat do PN promovido a full? aqui o PN
    // estava 'chat' — nome e personaKey copiados, access default 'chat'.
    expect(store.getChatAccess(EDUARDA_LID)).toBe("chat");
    expect(store.getChatPersonaKey(EDUARDA_LID)).toBe(EDUARDA_PN);
    expect(store.listAuthorizedChats().find((c) => c.chatJid === EDUARDA_LID)?.name).toBe("Eduarda");
    expect(findPhoneByLid).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: EDUARDA_LID }),
      expect.stringContaining("LID resolvido e chat criado"),
    );

    // 2ª mensagem do mesmo LID: já autorizado direto, sem nova resolução
    feed(msg({ id: "m2", text: "de novo" }));
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(findPhoneByLid).toHaveBeenCalledTimes(1);
    store.close();
  });

  it("caminho 1b: remoteJidAlt do payload resolve GRÁTIS (resolver da WAHA nunca é chamado)", async () => {
    const store = new BridgeStore(join(tmpDir, "b.sqlite3"));
    store.addChat(`${EDUARDA_PN}@s.whatsapp.net`, "Eduarda", EDUARDA_PN);
    const { adapter, feed, findPhoneByLid } = makeAdapter(async () => {
      throw new Error("não deveria ser chamado");
    });
    const { prompts } = start({ store, adapter });
    store.setChatAccess(`${EDUARDA_PN}@s.whatsapp.net`, "full"); // PN promovido
    feed(msg({ id: "m1", chatJidAlt: `${EDUARDA_PN}@s.whatsapp.net` }));
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    // S6: chat do LID NÃO copia access — nasce 'chat' sempre.
    expect(store.getChatAccess(EDUARDA_LID)).toBe("chat");
    expect(findPhoneByLid).not.toHaveBeenCalled();
    store.close();
  });

  it("caminho 2: PN não autorizado → blacklist persistente; 2ª mensagem descarta barato sem resolver", async () => {
    const dbPath = join(tmpDir, "c.sqlite3");
    const store = new BridgeStore(dbPath);
    const { adapter, feed, findPhoneByLid } = makeAdapter(async () => EDUARDA_PN);
    const { prompts } = start({ store, adapter });

    feed(msg({ id: "m1" }));
    await vi.waitFor(() => expect(store.isBlacklisted(EDUARDA_LID)).toBe(true));
    expect(prompts).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: EDUARDA_LID }),
      expect.stringContaining("LID em blacklist"),
    );

    feed(msg({ id: "m2", text: "insistindo" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(findPhoneByLid).toHaveBeenCalledTimes(1); // descarte barato
    expect(prompts).toHaveLength(0);

    // persistente entre instâncias
    store.close();
    const store2 = new BridgeStore(dbPath);
    expect(store2.isBlacklisted(EDUARDA_LID)).toBe(true);
    store2.close();
  });

  it("S5: blacklist automática grava o nome do contato quando a fonte o traz", async () => {
    const store = new BridgeStore(join(tmpDir, "s5.sqlite3"));
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {}),
      onMessage(cb) {
        handler = cb;
      },
      findPhoneByLid: vi.fn(async () => EDUARDA_PN),
      findContactName: vi.fn(async () => "Eduarda"),
    };
    startBridge({ config: makeConfig(), store, adapter, opencode: makeFakeOpencode(), logger });
    handler?.(msg({ id: "m1" }));
    await vi.waitFor(() => expect(store.isBlacklisted(EDUARDA_LID)).toBe(true));
    expect(store.listBlacklist()).toEqual([{ chatJid: EDUARDA_LID, name: "Eduarda" }]);
    store.close();
  });

  it("caminho 3: resolução falha → descarte SEM blacklist, sugere /add-chat, retry após TTL", async () => {
    vi.useFakeTimers();
    const store = new BridgeStore(join(tmpDir, "d.sqlite3"));
    const { adapter, feed, findPhoneByLid } = makeAdapter(async () => undefined);
    start({ store, adapter });

    feed(msg({ id: "m1" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.isBlacklisted(EDUARDA_LID)).toBe(false); // NUNCA blacklist sem resolução
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: EDUARDA_LID }),
      expect.stringContaining("/add-chat"),
    );
    expect(findPhoneByLid).toHaveBeenCalledTimes(1);

    // dentro do TTL de falha (10 min): não martela a WAHA
    feed(msg({ id: "m2" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(findPhoneByLid).toHaveBeenCalledTimes(1);

    // após o TTL: tenta de novo
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    feed(msg({ id: "m3" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(findPhoneByLid).toHaveBeenCalledTimes(2);
    store.close();
  });

  it("caminho 3b: resolver lança erro → mesmo tratamento (descarte, sem blacklist)", async () => {
    vi.useFakeTimers();
    const store = new BridgeStore(join(tmpDir, "e.sqlite3"));
    const { adapter, feed } = makeAdapter(async () => {
      throw new Error("waha down");
    });
    start({ store, adapter });
    feed(msg({ id: "m1" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.isBlacklisted(EDUARDA_LID)).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
    store.close();
  });

  it("regressão: chat LID já autorizado NUNCA chama o resolver", async () => {
    const store = new BridgeStore(join(tmpDir, "f.sqlite3"));
    store.addChat(EDUARDA_LID, "Eduarda", EDUARDA_PN);
    const { adapter, feed, findPhoneByLid } = makeAdapter(async () => EDUARDA_PN);
    const { prompts } = start({ store, adapter });
    feed(msg({ id: "m1" }));
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(findPhoneByLid).not.toHaveBeenCalled();
    store.close();
  });

  it("regressão: broadcast/status segue IGNORE_BROADCAST sem resolução (e sem blacklist)", async () => {
    const store = new BridgeStore(join(tmpDir, "g.sqlite3"));
    const { adapter, feed, findPhoneByLid } = makeAdapter(async () => EDUARDA_PN);
    start({ store, adapter });
    feed(msg({ id: "m1", chatJid: "status@broadcast", senderJid: "status@broadcast" }));
    feed(msg({ id: "m2", chatJid: "123@newsletter", senderJid: "123@newsletter" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(findPhoneByLid).not.toHaveBeenCalled();
    expect(store.isBlacklisted("status@broadcast")).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: "status@broadcast" }),
      "mensagem descartada pelo router",
    );
    store.close();
  });

  it("sem BOT_JID (multi-chat desligado) não tenta resolver LID algum", async () => {
    const store = new BridgeStore(join(tmpDir, "h.sqlite3"));
    const cfg = loadConfig({
      WAHA_API_KEY: "test-key",
      GROUP_JID: GROUP_JID,
      OWNER_JIDS: BOT_JID,
      PERMISSION_MODE: "ask",
      DB_PATH: "",
    });
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {}),
      onMessage(cb) {
        handler = cb;
      },
      findPhoneByLid: vi.fn(async () => EDUARDA_PN),
    };
    startBridge({ config: cfg, store, adapter, opencode: makeFakeOpencode(), logger });
    handler?.(msg({ id: "m1", chatJid: OUTRO_LID, senderJid: OUTRO_LID }));
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.findPhoneByLid).not.toHaveBeenCalled();
    expect(store.isBlacklisted(OUTRO_LID)).toBe(false);
    store.close();
  });
});
