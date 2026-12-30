// B3.1 — Regressão LEGADO (obrigatória, feat/auto-chat-modes).
//
// Prova que a branch integrada (router do auto-chat + store de modos +
// ensureSession por acesso) mantém o comportamento ATUAL da develop para os
// fluxos pré-existentes. Se algo aqui quebrar, é BUG da integração — conserte
// o código, NÃO o teste.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { BridgeStore } from "../src/store.js";
import { AdminCommands } from "../src/commands.js";
import { SentIds } from "../src/sent-ids.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

const GROUP_JID = "1203630@g.us"; // grupo-alvo legado ("IA")
const OWNER = "559999999999@s.whatsapp.net";
const BOT_JID = "559999999999"; // self-chat do dono = multi-chat ligado
const OTHER = "5511777777777@s.whatsapp.net"; // participante não-dono

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
}

function makeConfig(envOverrides: Record<string, string> = {}) {
  return loadConfig({
    WAHA_API_KEY: "test-key",
    GROUP_JID: GROUP_JID,
    GROUP_NAME: "IA",
    OWNER_JIDS: OWNER,
    PERMISSION_MODE: "ask",
    BOT_JID: BOT_JID,
    DB_PATH: "",
    ...envOverrides,
  });
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: "m1",
    chatJid: GROUP_JID,
    senderJid: OWNER,
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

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

function makeOpencode(overrides: Partial<OpenCodeClient> = {}) {
  const created: Array<{ permissionAction: string }> = [];
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const pending: Array<(v: Array<{ type: string; text?: string }>) => void> = [];
  const opencode: OpenCodeClient = {
    async createSession(opts) {
      created.push({ permissionAction: opts.permissionAction });
      return { sessionID: `sess-${created.length}` };
    },
    prompt(sessionID, parts) {
      prompts.push({ sessionID, text: parts.map((p) => p.text).join("") });
      return new Promise((resolve) => pending.push(resolve));
    },
    ...overrides,
  };
  return {
    opencode,
    created,
    prompts,
    resolvePrompt(reply: string) {
      const fn = pending.shift();
      expect(fn).toBeDefined();
      fn!([{ type: "text", text: reply }]);
    },
  };
}

describe("B3.1 regressão legado (comportamento da develop na branch integrada)", () => {
  let tmpDir: string;
  let store: BridgeStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "legacy-reg-"));
    store = new BridgeStore(join(tmpDir, "b.sqlite3"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function boot(extra: Partial<Parameters<typeof startBridge>[0]> = {}) {
    const cfg = makeConfig();
    const { adapter, sent, feed } = makeAdapter();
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
      sentIds: new SentIds(),
      logger,
      ...extra,
    });
    return { cfg, adapter, sent, feed, oc, commands, logger };
  }

  it("dono no grupo-alvo vira prompt e a resposta volta NO GRUPO", async () => {
    const { feed, oc, sent } = boot();
    feed(msg({ text: "listar arquivos" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]).toMatchObject({ text: "listar arquivos" });
    expect(oc.created[0]?.permissionAction).toBe("ask"); // PERMISSION_MODE governa (legado)
    oc.resolvePrompt("aqui estão");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ chatJid: GROUP_JID, text: "*Padmé :*\n\naqui estão" });
  });

  it("participante NÃO-dono no grupo NÃO vira prompt (contexto — descartado)", async () => {
    const { feed, oc, sent } = boot();
    feed(msg({ senderJid: OTHER, id: "n1", text: "eu também quero" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0); // nem sessão cria
    expect(sent).toHaveLength(0); // sem reply
  });

  it("chat registrado (/add-chat → access 'chat', S6) aceita o dono com permissão deny fixa", async () => {
    const chat = "5511888888888@s.whatsapp.net";
    store.addChat(chat, "Amigo"); // S6: nasce 'chat' (sem execução)'
    const { feed, oc, sent } = boot();
    feed(msg({ chatJid: chat, id: "r1", text: "prompt no chat registrado" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.created[0]?.permissionAction).toBe("deny"); // access 'chat' = deny fixo
    oc.resolvePrompt("resp");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ chatJid: chat, text: "*Padmé :*\n\nresp" }); // resposta na origem
  });

  it("self-chat do dono continua sendo o CONSOLE (comando responde; texto vira prompt)", async () => {
    const selfJid = `${BOT_JID}@s.whatsapp.net`;
    const { feed, oc, sent } = boot();
    // comando → resposta no self-chat (console)
    feed(msg({ chatJid: selfJid, senderJid: selfJid, fromMe: true, id: "s1", text: "/chats" }));
    await vi.waitFor(() => expect(sent.some((m) => m.chatJid === selfJid)).toBe(true));
    // texto comum → prompt na sessão do console
    feed(msg({ chatJid: selfJid, senderJid: selfJid, fromMe: true, id: "s2", text: "prompt no console" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]).toMatchObject({ text: "prompt no console" });
  });

  it("eco fromMe (id no cache de enviados) é descartado", async () => {
    const sentIds = new SentIds();
    const { feed, oc, sent } = boot({ sentIds });
    sentIds.record("eco-id-1");
    feed(msg({ fromMe: true, id: "eco-id-1", text: "eco do bot" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("mensagem DUPLICADA (WAHA message + message.any) é descartada uma vez", async () => {
    const { feed, oc } = boot();
    feed(msg({ id: "dup1", text: "só uma vez" }));
    feed(msg({ id: "dup1", text: "só uma vez" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(1); // não virou dois prompts
  });

  it("não-registrado no modo RESTRICTED (default) é descartado SEM reply — zero mudança até ligar o autônomo", async () => {
    const desconhecido = "5511666666666@s.whatsapp.net";
    expect(store.getMode()).toBe("restricted"); // default garantido
    const { feed, oc, sent, logger } = boot();
    feed(msg({ chatJid: desconhecido, senderJid: desconhecido, id: "u1", text: "oi?" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: desconhecido, reason: "nao-autorizada" }),
      "mensagem descartada pelo router",
    );
  });
});
