// Multi-agente (feat/multiagente-padme) M2: sessão nasce com o agente do
// chat e troca de agente recria a sessão (sem histórico cruzado).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { BridgeStore } from "../src/store.js";
import { SentIds } from "../src/sent-ids.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

function makeFakeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
}

function makeFakeAdapter() {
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

function makeFakeOpencode() {
  const created: Array<{ permissionAction: string; agent?: string }> = [];
  const pending: Array<(v: Array<{ type: string; text?: string }>) => void> = [];
  const opencode: OpenCodeClient = {
    async createSession(opts) {
      created.push({ permissionAction: opts.permissionAction, ...(opts as { agent?: string }) });
      return { sessionID: `sess-${created.length}` };
    },
    prompt(sessionID, parts) {
      void sessionID;
      void parts;
      return new Promise((resolve) => pending.push(resolve));
    },
  };
  return {
    opencode,
    created,
    resolvePrompt(reply: string) {
      const fn = pending.shift();
      expect(fn).toBeDefined();
      fn!([{ type: "text", text: reply }]);
    },
  };
}

describe("M2 — sessão com agente", () => {
  let dir: string;
  let store: BridgeStore;
  let config: ReturnType<typeof loadConfig>;
  let fake: ReturnType<typeof makeFakeAdapter>;
  let oc: ReturnType<typeof makeFakeOpencode>;
  let handle: ReturnType<typeof startBridge>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-sess-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
    config = loadConfig({
      WAHA_API_KEY: "k",
      GROUP_JID: "1203630@g.us",
      OWNER_JIDS: "559999999999@s.whatsapp.net",
      BOT_JID: "559999999999",
      PERMISSION_MODE: "ask",
    });
    fake = makeFakeAdapter();
    oc = makeFakeOpencode();
    handle = startBridge({
      config,
      store,
      adapter: fake.adapter,
      opencode: oc.opencode,
      sentIds: new SentIds(),
      logger: makeFakeLogger(),
    });
  });
  afterEach(() => {
    void handle.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("chat novo cria sessão com o agente default (padme) no body", async () => {
    fake.feed({ id: "m1", chatJid: "1203630@g.us", senderJid: "559999999999@s.whatsapp.net", fromMe: false, text: "oi", timestamp: Date.now() });
    await vi.waitFor(() => expect(oc.created).toHaveLength(1));
    expect(oc.created[0]?.agent).toBe("padme");
  });

  it("chat atribuído a eduarda cria sessão com agent=eduarda", async () => {
    store.setAgentFor("1203630@g.us", "eduarda");
    fake.feed({ id: "m2", chatJid: "1203630@g.us", senderJid: "559999999999@s.whatsapp.net", fromMe: false, text: "oi", timestamp: Date.now() });
    await vi.waitFor(() => expect(oc.created).toHaveLength(1));
    expect(oc.created[0]?.agent).toBe("eduarda");
  });

  it("self-chat do owner SEMPRE cria sessão com agent=eduarda (assign não vale)", async () => {
    // Assign prévio tentando sobrescrever o self-chat é ignorado (regra M1:
    // eduarda fixo); fromMe sem id no cache = dono digitando → prompt.
    store.setAgentFor("559999999999", "padme");
    fake.feed({ id: "m3", chatJid: "559999999999@s.whatsapp.net", senderJid: "559999999999@s.whatsapp.net", fromMe: true, text: "prompt do dono", timestamp: Date.now() });
    await vi.waitFor(() => expect(oc.created).toHaveLength(1));
    expect(oc.created[0]?.agent).toBe("eduarda");
  });
});

// (d) feat/reset-global-selfchat: após o reset global, o chat recria a sessão
// com o agente ATRIBUÍDO (roteamento chat_agents intocado — ensureSession).
describe("reset global — sessão nova mantém agente atribuído", () => {
  let dir: string;
  let store: BridgeStore;
  let config: ReturnType<typeof loadConfig>;
  let fake: ReturnType<typeof makeFakeAdapter>;
  let oc: ReturnType<typeof makeFakeOpencode>;
  let handle: ReturnType<typeof startBridge>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-reset-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
    config = loadConfig({
      WAHA_API_KEY: "k",
      GROUP_JID: "1203630@g.us",
      OWNER_JIDS: "559999999999@s.whatsapp.net",
      BOT_JID: "559999999999",
      PERMISSION_MODE: "ask",
    });
    fake = makeFakeAdapter();
    oc = makeFakeOpencode();
    handle = startBridge({
      config,
      store,
      adapter: fake.adapter,
      opencode: oc.opencode,
      sentIds: new SentIds(),
      logger: makeFakeLogger(),
    });
  });
  afterEach(() => {
    void handle.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("resetAllSessions derruba tudo; próximo prompt cria sessão NOVA com agent=atribuído", async () => {
    store.setAgentFor("1203630@g.us", "eduarda");
    fake.feed({ id: "r1", chatJid: "1203630@g.us", senderJid: "559999999999@s.whatsapp.net", fromMe: false, text: "antes do reset", timestamp: Date.now() });
    await vi.waitFor(() => expect(oc.created).toHaveLength(1));
    oc.resolvePrompt("ok"); // libera a cadeia da fila antes do reset
    const n = await handle.resetAllSessions();
    expect(n).toBe(1);
    expect(store.listSessions()).toEqual([]);

    fake.feed({ id: "r2", chatJid: "1203630@g.us", senderJid: "559999999999@s.whatsapp.net", fromMe: false, text: "depois do reset", timestamp: Date.now() });
    await vi.waitFor(() => expect(oc.created).toHaveLength(2));
    // 2ª createSession = sessão NOVA (não reuso da sess-1 derrubada)
    const criada = oc.created[1] as { agent?: string } | undefined;
    expect(criada?.agent).toBe("eduarda");
  });
});
