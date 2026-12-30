// fix/chat-silencioso-owner-lid: regressões do silêncio de comandos do dono.
// Bug real (journalctl 2026-12-30): dono no chat 1:1 dele com o bot chega com
// senderJid *@lid cuja user-part DIFERE do PN em OWNER_JIDS → isOwner não
// casa → dono tratado como chat-only → "/chat" descartado EM SILÊNCIO.
// Fix em duas frentes: (1) bridge lê owners do store (dinâmico, /add-owner
// passa a valer sem restart) + aprendizado de alias LID de dono; (2) /chat a
// seco responde com status + dica (coberto em commands-autochat.test.ts).
import { mkdtempSync, rmSync } from "node:fs";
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
const OWNER_PN = "47992469014";
const OWNER_LID = "17081336651918@lid";

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger & { info: ReturnType<typeof vi.fn> };
}

function makeConfig() {
  return loadConfig({
    WAHA_API_KEY: "test-key",
    GROUP_JID: GROUP_JID,
    OWNER_JIDS: `${OWNER_PN}@s.whatsapp.net`,
    PERMISSION_MODE: "ask",
    BOT_JID: BOT_JID,
    DB_PATH: "",
  });
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: "m1",
    chatJid: OWNER_LID,
    senderJid: OWNER_LID,
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeFakeOpencode(): OpenCodeClient {
  return {
    async createSession() {
      return { sessionID: "sess-1" };
    },
    async prompt(_sessionID, parts) {
      return [{ type: "text", text: `eco:${parts.map((p) => p.text).join("")}` }];
    },
  };
}

describe("owner @lid e owners do store (fix chat-silencioso-owner-lid)", () => {
  let tmpDir: string;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "owner-lid-"));
    logger = makeLogger();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeAdapter() {
    const sent: Array<{ chatJid: string; text: string }> = [];
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async (chatJid: string, text: string) => {
        sent.push({ chatJid, text });
      }),
      onMessage(cb: (m: InboundMessage) => void) {
        handler = cb;
      },
    };
    return { adapter, sent, feed: (m: InboundMessage) => handler?.(m) };
  }

  /** Comandos fake: grava os textos executados e responde sempre. */
  function makeCommands() {
    const cmds: string[] = [];
    return {
      cmds,
      handleCommand: async (text: string) => {
        cmds.push(text);
        return { handled: true, reply: `ok:${text}` };
      },
    };
  }

  /** Chat 1:1 do dono com o bot, autorizado com access 'chat'. */
  function makeStore(): BridgeStore {
    const store = new BridgeStore(join(tmpDir, `bridge-${Math.random().toString(36).slice(2)}.sqlite3`));
    store.addChat(OWNER_LID, "Vicente", OWNER_PN);
    store.setChatAccess(OWNER_LID, "chat");
    return store;
  }

  it("regressão do silêncio: dono @lid com chatJidAlt → /chat RESponde e alias LID entra no store", async () => {
    const store = makeStore();
    const { adapter, sent, feed } = makeAdapter();
    const commands = makeCommands();
    startBridge({
      config: makeConfig(),
      store,
      adapter,
      opencode: makeFakeOpencode(),
      commands,
      logger,
    });

    // Antes do fix: senderJid @lid (user-part ≠ PN do OWNER_JIDS) → dono
    // classificado chat-only → descarte silencioso (sent vazio).
    feed(
      msg({
        text: "/chat",
        chatJidAlt: `${OWNER_PN}@s.whatsapp.net`,
      }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.chatJid).toBe(OWNER_LID);
    expect(sent[0]?.text).not.toBe("");
    expect(commands.cmds).toContain("/chat");
    // Alias LID aprendido: o dono passa a ser reconhecido pelo store.
    expect(store.listOwners()).toContain(OWNER_LID);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ lidJid: OWNER_LID, pn: OWNER_PN }),
      expect.stringContaining("alias LID de owner aprendido"),
    );
    store.close();
  });

  it("2ª mensagem SEM chatJidAlt: dono @lid reconhecido pelo store (alias já aprendido)", async () => {
    const store = makeStore();
    store.addOwner(OWNER_LID); // alias já no store (1ª mensagem da vida real)
    const { adapter, sent, feed } = makeAdapter();
    const commands = makeCommands();
    startBridge({
      config: makeConfig(),
      store,
      adapter,
      opencode: makeFakeOpencode(),
      commands,
      logger,
    });

    feed(msg({ text: "/owners", chatJidAlt: undefined }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(commands.cmds).toContain("/owners");
    expect(sent[0]?.text).toContain("/owners");
    store.close();
  });

  it("owners do store são EFETIVOS no bridge: /add-owner sem restart vale na hora", async () => {
    const store = makeStore();
    const { adapter, sent, feed } = makeAdapter();
    const commands = makeCommands();
    startBridge({
      config: makeConfig(),
      store,
      adapter,
      opencode: makeFakeOpencode(),
      commands,
      logger,
    });

    // Novo dono NÃO presente no OWNER_JIDS do env, registrado direto no store
    // (equivale a /add-owner executado pelo dono em produção).
    const NOVO = "551177777777";
    store.addOwner(`${NOVO}@s.whatsapp.net`);

    feed(
      msg({
        id: "m2",
        chatJid: `${NOVO}@s.whatsapp.net`,
        senderJid: `${NOVO}@s.whatsapp.net`,
        text: "/ping",
      }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // Prova de que o bridge leu o STORE (não só o env): o comando do novo
    // dono é executado e responde — não é descartado como chat-only.
    expect(commands.cmds).toContain("/ping");
    expect(sent[0]?.text).toContain("/ping");
    store.close();
  });

  it("fallback defensivo: store sem owners → bridge usa config.ownerJids (comportamento anterior)", async () => {
    // Store construído SEM seedOwners (injeção manual): owners vazia — a env
    // precisa continuar reconhecendo o dono, como antes do fix.
    const store = new BridgeStore(join(tmpDir, "fallback.sqlite3"));
    const { adapter, sent, feed } = makeAdapter();
    const commands = makeCommands();
    startBridge({
      config: makeConfig(),
      store,
      adapter,
      opencode: makeFakeOpencode(),
      commands,
      logger,
    });

    feed(
      msg({
        chatJid: `${OWNER_PN}@s.whatsapp.net`,
        senderJid: `${OWNER_PN}@s.whatsapp.net`,
        text: "/ping",
      }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(commands.cmds).toContain("/ping");
    store.close();
  });
});

describe("senderJid vazio em chat 1:1 (fix payload real WAHA)", () => {
  let tmpDir: string;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "owner-lid-vazio-"));
    logger = makeLogger();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeAdapter() {
    const sent: Array<{ chatJid: string; text: string }> = [];
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async (chatJid: string, text: string) => {
        sent.push({ chatJid, text });
      }),
      onMessage(cb: (m: InboundMessage) => void) {
        handler = cb;
      },
    };
    return { adapter, sent, feed: (m: InboundMessage) => handler?.(m) };
  }

  function makeCommands() {
    const cmds: string[] = [];
    return {
      cmds,
      handleCommand: async (text: string) => {
        cmds.push(text);
        return { handled: true, reply: `ok:${text}` };
      },
    };
  }

  /** Payload REAL da WAHA em 1:1: sem `participant` → senderJid "" (journal
   *  2026-12-30 15:30: `"senderJid":""`). O remetente em 1:1 É o próprio chat. */
  it("regressão: senderJid vazio em 1:1 → dono com alias LID no store executa comando", async () => {
    const store = new BridgeStore(join(tmpDir, `bridge-${Math.random().toString(36).slice(2)}.sqlite3`));
    store.addChat(OWNER_LID, "Vicente", OWNER_PN);
    store.setChatAccess(OWNER_LID, "chat");
    store.addOwner(OWNER_LID); // alias já aprendido (1ª mensagem)
    const { adapter, sent, feed } = makeAdapter();
    const commands = makeCommands();
    startBridge({
      config: makeConfig(),
      store,
      adapter,
      opencode: makeFakeOpencode(),
      commands,
      logger,
    });

    feed(
      msg({
        text: "/chat",
        senderJid: "", // payload real da WAHA em 1:1 (sem participant)
        chatJidAlt: `${OWNER_PN}@s.whatsapp.net`,
      }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(commands.cmds).toContain("/chat");
    store.close();
  });

  it("regressão: senderJid vazio + alias aprendido NA mensagem → comando executa", async () => {
    const store = new BridgeStore(join(tmpDir, `bridge-${Math.random().toString(36).slice(2)}.sqlite3`));
    store.addChat(OWNER_LID, "Vicente", OWNER_PN);
    store.setChatAccess(OWNER_LID, "chat");
    // SEM addOwner prévio: o alias tem que ser aprendido NESTA mensagem via
    // chatJidAlt (learnOwnerLid) e o remetente efetivo é o chat 1:1.
    const { adapter, sent, feed } = makeAdapter();
    const commands = makeCommands();
    startBridge({
      config: makeConfig(),
      store,
      adapter,
      opencode: makeFakeOpencode(),
      commands,
      logger,
    });

    feed(
      msg({
        text: "/chat",
        senderJid: "",
        chatJidAlt: `${OWNER_PN}@s.whatsapp.net`,
      }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(commands.cmds).toContain("/chat");
    expect(store.listOwners()).toContain(OWNER_LID);
    store.close();
  });
});
