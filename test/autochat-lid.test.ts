// BUG E2E real (G2): auto-chat chega como @lid do bot (LID ≠ número @c.us do
// BOT_JID) e o anti-eco descartava TODA mensagem do auto-chat como "eco
// (fromMe)" — dono falava e nada respondia.
//
// Contrato do fix:
//   1. Boot resolve o "me" da sessão WAHA (GET /api/{session}/me → {id, lid})
//      e monta o conjunto botJids (BOT_JID do env + user-part de me.id/me.lid).
//   2. Self-chat casa contra o CONJUNTO por user-part (@c.us E @lid).
//   3. Anti-eco isenta o auto-chat: fromMe no self-chat NUNCA é "eco"
//      (viram self-chat-owner); fromMe em OUTRO chat continua eco.
//   4. Eco por id no cache SentIds segue descartado TAMBÉM no auto-chat.
//   5. Falha ao resolver o me = degradação graciosa (só BOT_JID do env).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { loadConfig, isSelfChatAny } from "../src/config.js";
import { routeDecision } from "../src/router.js";
import { BridgeStore } from "../src/store.js";
import { AdminCommands } from "../src/commands.js";
import { SentIds } from "../src/sent-ids.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

const GROUP_JID = "1203630@g.us";
const BOT_CUS = "5547933827298"; // BOT_JID do env (forma @c.us)
const BOT_LID = "3187419385937"; // LID real do bot (E2E: número DIFERENTE)
const SELF_CUS = `${BOT_CUS}@s.whatsapp.net`;
const SELF_LID = `${BOT_LID}@lid`;
const OTHER = "5511777777777@s.whatsapp.net";

const SESSION_ME = { id: `${BOT_CUS}@s.whatsapp.net`, lid: `${BOT_LID}@lid` };

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
}

function makeConfig() {
  return loadConfig({
    WAHA_API_KEY: "test-key",
    GROUP_JID: GROUP_JID,
    OWNER_JIDS: BOT_CUS,
    PERMISSION_MODE: "ask",
    BOT_JID: BOT_CUS,
    DB_PATH: "",
  });
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: "m1",
    chatJid: SELF_LID,
    senderJid: SELF_LID,
    fromMe: true,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

type SessionMe = { id?: string; lid?: string };

function makeAdapter(opts: { sessionMe?: SessionMe | null; sendResult?: { id?: string; ids?: string[] } } = {}) {
  const sent: Array<{ chatJid: string; text: string }> = [];
  let handler: ((m: InboundMessage) => void) | null = null;
  const adapter: ChannelAdapter & { getSessionMe?: () => Promise<SessionMe> } = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    sendMessage: vi.fn(async (chatJid: string, text: string) => {
      sent.push({ chatJid, text });
      return opts.sendResult;
    }),
    onMessage(cb: (m: InboundMessage) => void) {
      handler = cb;
    },
    ...(opts.sessionMe !== null
      ? {
          getSessionMe:
            opts.sessionMe === undefined
              ? async () => SESSION_ME
              : async () => opts.sessionMe as SessionMe,
        }
      : {}),
  };
  return { adapter, sent, feed: (m: InboundMessage) => handler?.(m) };
}

function makeOpencode() {
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const pending: Array<(v: Array<{ type: string; text?: string }>) => void> = [];
  const opencode: OpenCodeClient = {
    async createSession() {
      return { sessionID: `sess-${prompts.length + 1}` };
    },
    prompt(sessionID, parts) {
      prompts.push({ sessionID, text: parts.map((p) => p.text).join("") });
      return new Promise((resolve) => pending.push(resolve));
    },
  };
  return {
    opencode,
    prompts,
    resolvePrompt(reply: string) {
      const fn = pending.shift();
      expect(fn).toBeDefined();
      fn!([{ type: "text", text: reply }]);
    },
  };
}

describe("auto-chat do bot casa @lid e @c.us (fix E2E G2)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "autochat-lid-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function boot(adapterOpts: Parameters<typeof makeAdapter>[0] = {}, sentIds?: SentIds) {
    const cfg = makeConfig();
    const store = new BridgeStore(join(tmpDir, "b.sqlite3"));
    const { adapter, sent, feed } = makeAdapter(adapterOpts);
    const oc = makeOpencode();
    const commands = new AdminCommands({
      store,
      modes: store,
      waha: { listChats: async () => [] },
      config: cfg,
    });
    const logger = makeLogger();
    startBridge({
      config: cfg,
      store,
      adapter,
      opencode: oc.opencode,
      commands,
      sentIds: sentIds ?? new SentIds(),
      logger,
    });
    return { sent, feed, oc, logger, store };
  }

  it("fromMe no auto-chat forma @lid (LID≠número do BOT_JID) vira comando — NÃO é eco", async () => {
    const { feed, sent } = boot();
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, id: "l1", text: "/chat status" }));
    await vi.waitFor(
      () => expect(sent.some((m) => m.chatJid === SELF_LID)).toBe(true),
      { timeout: 2000 },
    );
    expect(sent[0]?.text).toContain("Modo:");
  });

  it("aprendizado preguiçoso LID→PN: LID não registrado com chatJidAlt de PN registrado vira alias e é admitido", async () => {
    const { feed, oc, store } = boot();
    store.addChat("5547933840511@s.whatsapp.net", "Eduarda", "5547933840511");
    const lid = "195357208219716@lid";
    feed(
      msg({
        chatJid: lid,
        senderJid: lid,
        fromMe: false,
        id: "learn-1",
        text: "oi, tudo bem?",
        chatJidAlt: "5547933840511@s.whatsapp.net",
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1), { timeout: 2000 });
    // Prompt ganha prefixo de interlocutor do chat registrado (feat/prompt-interlocutor)
    expect(oc.prompts[0]?.text).toContain("oi, tudo bem?");
    expect(store.listAuthorizedChats()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chatJid: lid, kind: "chat", name: "Eduarda", access: "chat" }),
      ]),
    );
    expect(store.getChatPersonaKey(lid)).toBe("5547933840511");
  });

  it("aprendizado LID→PN preserva access 'chat' do PN e não cria alias sem PN registrado", async () => {
    const { feed, oc, store } = boot();
    store.addChat("5547933840511@s.whatsapp.net", "Eduarda", "5547933840511");
    store.setChatAccess("5547933840511@s.whatsapp.net", "chat");
    const lid = "195357208219716@lid";
    feed(
      msg({
        chatJid: lid,
        senderJid: lid,
        fromMe: false,
        id: "learn-2",
        text: "oi",
        chatJidAlt: "5547933840511@s.whatsapp.net",
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1), { timeout: 2000 });
    expect(store.getChatAccess(lid)).toBe("chat");

    // LID de outro número sem PN cadastrado continua descartado (sem alias)
    const unknown = "999999999999999@lid";
    feed(
      msg({
        chatJid: unknown,
        senderJid: unknown,
        fromMe: false,
        id: "learn-3",
        text: "oi",
        chatJidAlt: "5547999999999@s.whatsapp.net",
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(oc.prompts).toHaveLength(1);
    expect(store.getChatAccess(unknown)).toBeUndefined();
  });

  it("fromMe no auto-chat forma @c.us continua virando comando (regressão)", async () => {
    const { feed, sent } = boot();
    feed(msg({ chatJid: SELF_CUS, senderJid: SELF_CUS, id: "c1", text: "/chat status" }));
    await vi.waitFor(
      () => expect(sent.some((m) => m.chatJid === SELF_CUS)).toBe(true),
      { timeout: 2000 },
    );
    expect(sent[0]?.text).toContain("Modo:");
  });

  it("fromMe em chat individual de TERCEIRO continua descartado como eco (regressão anti-eco)", async () => {
    const { feed, oc, sent, logger } = boot();
    feed(msg({ chatJid: OTHER, senderJid: OTHER, fromMe: true, id: "t1", text: "mensagem minha em chat alheio" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: OTHER }),
      "mensagem descartada: eco (fromMe)",
    );
  });

  it("eco com id no cache SentIds no AUTO-CHAT é descartado (dedupe de envio próprio)", async () => {
    const sentIds = new SentIds();
    const { feed, oc, sent } = boot({}, sentIds);
    sentIds.record("resp-id-1"); // resposta que o bridge enviou ao self-chat
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, fromMe: true, id: "resp-id-1", text: "resposta do bot" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("regressão loop de eco: resposta no self-chat volta com id serializado do webhook (true_<chat>_<keyId>) e é descartada", async () => {
    const sentIds = new SentIds();
    // SendText NOWEB devolve key.id cru (3EB0...); webhook devolve true_<chat>_3EB0...
    const { feed, oc, sent } = boot({ sendResult: { id: "3EB0RESP123" } }, sentIds);
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, id: "true_3187419385937@lid_OWNER1", text: "oi bot" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1), { timeout: 2000 });
    oc.resolvePrompt("resposta da bridge");
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 2000 });
    expect(sent[0]).toEqual({ chatJid: SELF_LID, // feat/multiagente-padme: self-chat do owner é SEMPRE eduarda
    text: "*Eduarda :*\n\nresposta da bridge",
  });

    // Webhook devolve o eco da própria resposta (id serializado, formato diferente do cache)
    feed(
      msg({
        chatJid: SELF_LID,
        senderJid: SELF_LID,
        fromMe: true,
        id: "true_3187419385937@lid_3EB0RESP123",
        text: "resposta da bridge",
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(oc.prompts).toHaveLength(1); // NUNCA vira novo prompt
    expect(sent).toHaveLength(1); // NUNCA responde de novo

    // Dono digitando mensagem nova continua funcionando
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, id: "true_3187419385937@lid_OWNER2", text: "mensagem nova do dono" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2), { timeout: 2000 });
    expect(oc.prompts[1]?.text).toBe("mensagem nova do dono");
  });

  it("fallback de segurança: sem id no retorno do sendText, eco com texto idêntico ainda é descartado", async () => {
    const sentIds = new SentIds();
    const { feed, oc, sent } = boot({ sendResult: undefined }, sentIds);
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, id: "OWNER-FALLBACK", text: "pergunta" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1), { timeout: 2000 });
    oc.resolvePrompt("resposta sem id");
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 2000 });

    // adapter não devolveu id; webhook traz id desconhecido mas texto idêntico
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, fromMe: true, id: "formato-desconhecido", text: "resposta sem id" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(oc.prompts).toHaveLength(1);
    expect(sent).toHaveLength(1);

    // texto diferente do dono continua entrando
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, id: "OWNER-NOVO", text: "outra coisa" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2), { timeout: 2000 });
  });

  it("getSessionMe AUSENTE: degrada para BOT_JID do env — @c.us funciona; @lid NÃO casa (comportamento degradado, documentado)", async () => {
    const { feed, sent } = boot({ sessionMe: null });
    // @c.us funciona
    feed(msg({ chatJid: SELF_CUS, senderJid: SELF_CUS, id: "d1", text: "/chat status" }));
    await vi.waitFor(() => expect(sent.some((m) => m.chatJid === SELF_CUS)).toBe(true), { timeout: 2000 });
    // @lid não casa → eco
    feed(msg({ chatJid: SELF_LID, senderJid: SELF_LID, id: "d2", text: "/chat status" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(sent.filter((m) => m.chatJid === SELF_LID)).toHaveLength(0);
  });

  it("getSessionMe FALHANDO (WAHA offline): boot segue com BOT_JID do env (warn), @c.us funciona", async () => {
    const cfg = makeConfig();
    const store = new BridgeStore(join(tmpDir, "b.sqlite3"));
    let handler: ((m: InboundMessage) => void) | null = null;
    const sent: Array<{ chatJid: string; text: string }> = [];
    const adapter: ChannelAdapter & { getSessionMe: () => Promise<SessionMe> } = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async (chatJid: string, text: string) => {
        sent.push({ chatJid, text });
      }),
      onMessage(cb: (m: InboundMessage) => void) {
        handler = cb;
      },
      getSessionMe: async () => {
        throw new Error("WAHA offline");
      },
    };
    const oc = makeOpencode();
    const commands = new AdminCommands({ store, modes: store, waha: { listChats: async () => [] }, config: cfg });
    const logger = makeLogger();
    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, sentIds: new SentIds(), logger });
    const feed = (m: InboundMessage) => handler?.(m);
    feed(msg({ chatJid: SELF_CUS, senderJid: SELF_CUS, id: "f1", text: "/chat status" }));
    await vi.waitFor(() => expect(sent.some((m) => m.chatJid === SELF_CUS)).toBe(true), { timeout: 2000 });
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("isSelfChatAny + routeDecision multi-JID (puros)", () => {
  const botJids = [BOT_CUS, BOT_LID];

  it("casa @c.us e @lid por user-part; rejeita terceiro", () => {
    expect(isSelfChatAny(SELF_CUS, botJids)).toBe(true);
    expect(isSelfChatAny(SELF_LID, botJids)).toBe(true);
    expect(isSelfChatAny(OTHER, botJids)).toBe(false);
    expect(isSelfChatAny("", botJids)).toBe(false);
  });

  it("routeDecision: auto-chat @lid e @c.us → admin (multi-JID)", () => {
    const deps = {
      mode: "restricted" as const,
      chatAccess: () => undefined,
      isSelfChat: (jid: string) => isSelfChatAny(jid, botJids),
    };
    expect(routeDecision({ chatJid: SELF_LID }, deps)).toEqual({ action: "admin" });
    expect(routeDecision({ chatJid: SELF_CUS }, deps)).toEqual({ action: "admin" });
  });
});
