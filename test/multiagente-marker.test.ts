// Multi-agente (feat/multiagente-padme) M3: marker de resposta POR CHAT
// (derivado do agente atribuído) e anti-eco que reconhece TODOS os markers.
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
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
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

describe("M3 — marker por agente e anti-eco multi-agente", () => {
  let dir: string;
  let store: BridgeStore;
  let fake: ReturnType<typeof makeFakeAdapter>;
  let oc: ReturnType<typeof makeFakeOpencode>;
  let handle: ReturnType<typeof startBridge>;
  let logger: Logger;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-marker-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
    const config = loadConfig({
      WAHA_API_KEY: "k",
      GROUP_JID: "1203630@g.us",
      OWNER_JIDS: "559999999999@s.whatsapp.net",
      BOT_JID: "559999999999",
      PERMISSION_MODE: "ask",
    });
    fake = makeFakeAdapter();
    oc = makeFakeOpencode();
    logger = makeFakeLogger();
    handle = startBridge({ config, store, adapter: fake.adapter, opencode: oc.opencode, sentIds: new SentIds(), logger });
  });
  afterEach(() => {
    void handle.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  function feed(text: string, chatJid = "1203630@g.us", fromMe = false, id = `m-${Math.random()}`) {
    fake.feed({ id, chatJid, senderJid: "559999999999@s.whatsapp.net", fromMe, text, timestamp: Date.now() });
  }

  it("resposta em chat default sai com *Padmé :*", async () => {
    feed("oi");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("resposta");
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]?.text.startsWith("*Padmé :*")).toBe(true);
  });

  it("chat atribuído a eduarda sai com *Eduarda :*", async () => {
    store.setAgentFor("1203630@g.us", "eduarda");
    feed("oi");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("resposta");
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]?.text.startsWith("*Eduarda :*")).toBe(true);
  });

  it("eco fromMe com prefixo Eduarda é descartado", () => {
    feed("*Eduarda :*\n\necho", "1203630@g.us", true);
    expect(oc.prompts).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: "1203630@g.us" }),
      expect.stringContaining("eco"),
    );
  });

  it("eco fromMe com prefixo Padmé continua descartado (regressão)", () => {
    feed("*Padmé :*\n\necho", "1203630@g.us", true);
    expect(oc.prompts).toHaveLength(0);
  });

  it("contato REAL (não fromMe) com texto começando em *Eduarda :* NÃO é descartado", async () => {
    feed("*Eduarda :* fala isso pra ele", "1203630@g.us", false);
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toContain("*Eduarda :*");
  });

  it("contato REAL (não fromMe) com prefixo Padmé NÃO é descartado (fromMe é a condição primária)", async () => {
    feed("*Padmé :* alguém citando o bot", "1203630@g.us", false);
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });
});
