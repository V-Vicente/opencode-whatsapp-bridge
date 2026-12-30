// Testes do bridge core — caminho crítico do MVP (B3).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyChat, extractReplyText, isOwner, startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { BridgeStore } from "../src/store.js";
import { AdminCommands } from "../src/commands.js";
import { SentIds } from "../src/sent-ids.js";
import { MediaTooLargeError } from "../src/waha-client.js";
import { MediaUnsupportedError } from "../src/media.js";
import type { MediaBridgeService } from "../src/bridge.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

function makeFakeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger & { error: ReturnType<typeof vi.fn> };
}

function baseEnv() {
  return {
    WAHA_API_KEY: "test-key",
    GROUP_JID: "1203630@g.us",
    OWNER_JIDS: "559999999999@s.whatsapp.net,123456789@lid",
    PERMISSION_MODE: "ask",
    DB_PATH: "",
  };
}

function makeConfig(envOverrides: Record<string, string> = {}) {
  return loadConfig({ ...baseEnv(), ...envOverrides });
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: "m1",
    chatJid: "1203630@g.us",
    senderJid: "559999999999@s.whatsapp.net",
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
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

function makeFakeOpencode(overrides: Partial<OpenCodeClient> = {}) {
  const created: Array<{ permissionAction: string }> = [];
  const prompts: Array<{ sessionID: string; text: string; opts?: { timeoutMs?: number } }> = [];
  const pending: Array<(v: Array<{ type: string; text?: string }>) => void> = [];
  const opencode: OpenCodeClient = {
    async createSession(opts) {
      created.push({ permissionAction: opts.permissionAction });
      return { sessionID: `sess-${created.length}` };
    },
    prompt(sessionID, parts, opts) {
      prompts.push({ sessionID, text: parts.map((p) => p.text).join(""), opts });
      return new Promise((resolve) => pending.push(resolve));
    },
    ...overrides,
  };
  return {
    opencode,
    created,
    prompts,
    /** Libera a 1ª prompt pendente com a resposta dada. */
    resolvePrompt(reply: string) {
      const fn = pending.shift();
      expect(fn).toBeDefined();
      fn!([{ type: "text", text: reply }]);
    },
  };
}

describe("isOwner (normalização número ↔ LID)", () => {
  const owners = ["559999999999@s.whatsapp.net", "123456789@lid"];
  it("casa jid exato", () => {
    expect(isOwner("559999999999@s.whatsapp.net", owners)).toBe(true);
    expect(isOwner("123456789@lid", owners)).toBe(true);
  });
  it("casa mesma parte local com domínio trocado", () => {
    expect(isOwner("559999999999@lid", owners)).toBe(true);
    expect(isOwner("123456789@s.whatsapp.net", owners)).toBe(true);
  });
  it("rejeita não-dono", () => {
    expect(isOwner("777@lid", owners)).toBe(false);
    expect(isOwner("777@s.whatsapp.net", owners)).toBe(false);
  });
  it("rejeita jid sem @", () => {
    expect(isOwner("559999999999", owners)).toBe(true); // parte local casa
    expect(isOwner("", owners)).toBe(false);
  });
});

describe("extractReplyText", () => {
  it("junta parts text não-ignored", () => {
    expect(
      extractReplyText([
        { type: "text", text: "parte 1" },
        { type: "step-start" },
        { type: "text", text: " ignored ", ignored: true },
        { type: "text", text: "parte 2" },
      ]),
    ).toBe("parte 1\nparte 2");
  });
  it("retorna vazio sem parts de texto", () => {
    expect(extractReplyText([{ type: "step-start" }])).toBe("");
  });
});

describe("startBridge — caminho crítico", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-test-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("dono dispara prompt na sessão criada e resposta volta pelo adapter", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "listar arquivos" }));

    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]).toMatchObject({ sessionID: "sess-1", text: "listar arquivos" });
    expect(oc.created[0]?.permissionAction).toBe("ask"); // PERMISSION_MODE default

    oc.resolvePrompt("aqui estão");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ chatJid: "1203630@g.us", text: "*Padmé :*\n\naqui estão" });
  });

  it("reaproveita sessão do store (cria só uma vez)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    store.upsertSession(cfg.groupJid, "sess-existente");
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));

    oc.resolvePrompt("resp um"); // libera a fila para a 2ª
    feed(msg({ id: "m2", text: "dois" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    oc.resolvePrompt("resp dois");

    expect(oc.created).toHaveLength(0);
    expect(oc.prompts.every((p) => p.sessionID === "sess-existente")).toBe(true);
  });

  it.each([
    ["deny-all", "deny"],
    ["allow", "allow"],
    ["ask", "ask"],
  ] as const)("PERMISSION_MODE=%s → action=%s na criação de sessão", async (mode, action) => {
    const cfg = makeConfig({ PERMISSION_MODE: mode });
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "x" }));
    await vi.waitFor(() => expect(oc.created).toHaveLength(1));
    expect(oc.created[0]?.permissionAction).toBe(action);
  });

  it("não-dono não dispara prompt", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ senderJid: "777@lid", text: "ejecuta" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("fromMe é ignorado (anti-eco)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ fromMe: true }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("anti-eco por prefixo: fromMe com *Padmé :* é descartado; CONTATO REAL (fromMe=false) com prefixo NÃO é descartado (multi-agente: fromMe é a condição primária)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    // feat/multiagente-padme: o descarte por prefixo é gated em fromMe —
    // eco de verdade é fromMe; contato real com texto parecido vira prompt.
    feed(msg({ fromMe: true, id: "eco-prefixo", text: "*Padmé :*\n\nresposta que voltou" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: cfg.groupJid, id: "eco-prefixo" }),
      "mensagem descartada: eco (prefixo de agente)",
    );

    // Contato real (fromMe=false) com o MESMO prefixo NÃO é descartado.
    feed(msg({ fromMe: false, id: "eco-prefixo-real", text: "*Padmé :*\n\nresposta que voltou" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(1);

    // Libera a fila do chat (o prompt pendente bloqueia o próximo job).
    oc.resolvePrompt("ok");

    // Mensagem sem o marcador segue o fluxo normal (vira prompt)
    feed(msg({ fromMe: false, id: "normal-1", text: "mensagem normal do dono" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts.map((p) => p.text)).toContain("mensagem normal do dono");
  });

  it("resposta enviada pela bridge sai prefixada com *Padmé :*", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ id: "p-prefixo", text: "pergunta" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("resposta do OpenCode");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toEqual({
      chatJid: cfg.groupJid,
      text: "*Padmé :*\n\nresposta do OpenCode",
    });
  });

  it("chat diferente do GROUP_JID é ignorado", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ chatJid: "outro@g.us" }));
    feed(msg({ chatJid: "559999999999@s.whatsapp.net" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("fila serializa: 2ª msg do dono só roda após 1ª terminar", async () => {
    const cfg = makeConfig({ RATE_LIMIT_PER_MIN: "10" });
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ id: "m1", text: "primeira" }));
    feed(msg({ id: "m2", text: "segunda" }));

    // fila serial: só a 1ª chega ao opencode até a 1ª terminar
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts.map((p) => p.text)).toEqual(["primeira"]);

    oc.resolvePrompt("resp 1");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts[1]?.text).toBe("segunda");

    oc.resolvePrompt("resp 2");
  });

  it("erro do opencode → mensagem de sistema no grupo", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const logger = makeFakeLogger();
    const oc = makeFakeOpencode({
      prompt: async () => {
        throw new Error("boom");
      },
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "quebra" }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ chatJid: "1203630@g.us", text: "*Padmé :*\n\nError: failed to reach OpenCode." });
    expect(logger.error).toHaveBeenCalled();
  });

  it("erro ao criar sessão também vira mensagem de sistema", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode({
      createSession: async () => {
        throw new Error("down");
      },
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "x" }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.text).toBe("*Padmé :*\n\nError: failed to reach OpenCode.");
  });

  it("resposta vazia (sem parts text) envia fallback ao grupo (não mais silêncio)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "x" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]?.text).toBe(
      "*Padmé :*\n\nOpenCode respondeu sem conteúdo de texto — verifique os logs do bridge.",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: "sess-1" }),
      "OpenCode respondeu sem conteúdo de texto",
    );
  });

  it("rate limit: bloqueia após N msgs/min com 1 aviso", async () => {
    const cfg = makeConfig({ RATE_LIMIT_PER_MIN: "2" });
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode({ prompt: async () => [{ type: "text", text: "ok" }] });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ id: "m1", text: "a" }));
    feed(msg({ id: "m2", text: "b" }));
    feed(msg({ id: "m3", text: "c" }));
    feed(msg({ id: "m4", text: "d" }));

    // respostas "ok" das 2 primeiras + exatamente 1 aviso de rate limit
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    const rateLimitMsgs = sent.filter((s) => s.text.includes("Rate limit"));
    expect(rateLimitMsgs).toHaveLength(1);
    expect(sent.filter((s) => s.text === "*Padmé :*\n\nok")).toHaveLength(2);
  });

  it("texto iniciando com / do dono não vira prompt e vai para permissions.onOwnerMessage", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = { onPermissionAsked: async () => "reject" as const, onOwnerMessage: (t: string) => received.push(t) };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions });
    feed(msg({ text: "/status" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("sem permissions injetado, '/' é apenas descartado", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "/comando" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe("grupo não resolvido (GROUP_NAME → JID no boot)", () => {
  it("GROUP_JID vazio: não processa nada e loga erro claro", async () => {
    const cfg = { ...makeConfig(), groupJid: "" }; // resolvedor (waha-client) não rodou
    const store = new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Grupo 'IA' não resolvido"),
    );
  });

  it("GROUP_JID placeholder REPLACE_WITH: idem", async () => {
    const cfg = { ...makeConfig(), groupJid: "REPLACE_WITH_GROUP_JID@g.us" };
    const store = new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("não resolvido"));
  });
});

describe("roteamento de decisões do dono (SIM/NÃO / pendente / /)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
  }
  function makePermissions(opts: { hasPending?: () => boolean } = {}) {
    const received: string[] = [];
    return {
      received,
      handler: {
        onPermissionAsked: async () => "reject" as const,
        onOwnerMessage: (t: string) => received.push(t),
        ...(opts.hasPending ? { hasPending: opts.hasPending } : {}),
      },
    };
  }

  it("SIM/NÃO/NAO (case-insensitive, com espaços) vão ao handler e não viram prompt", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "SIM" }));
    feed(msg({ id: "m2", text: "  nao  " }));
    feed(msg({ id: "m3", text: "NÃO" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["SIM", "  nao  ", "NÃO"]);
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("regressão: sessão reusada do store é marcada como própria (markOwnSession)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    store.upsertSession(cfg.groupJid, "sess-existente");
    const { adapter, feed } = makeFakeAdapter();
    const marked: string[] = [];
    const oc = makeFakeOpencode({
      markOwnSession: (sid: string) => marked.push(sid),
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));

    expect(marked).toEqual(["sess-existente"]);
    expect(oc.created).toHaveLength(0); // reuso: não cria sessão nova
  });

  it("regressão: 'yes' do dono com pendente vai a permissions e NÃO vira prompt (decisões em inglês)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions({ hasPending: () => true });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "yes" }));
    feed(msg({ id: "m2", text: "YES." }));
    feed(msg({ id: "m3", text: "no" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["yes", "YES.", "no"]);
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("regressão: 'yes' SEM pendente também não vira prompt (é decisão reconhecida)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "yes" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["yes"]); // roteado ao handler (que ignora sem pendente)
    expect(oc.prompts).toHaveLength(0);
  });

  it("hasPending true: TODO texto do dono vai ao handler, nada ao opencode", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions({ hasPending: () => true });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "bom dia" }));
    feed(msg({ id: "m2", text: "tudo bem?" }));
    feed(msg({ id: "m3", text: "sim" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["bom dia", "tudo bem?", "sim"]);
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("sem pendente: 'bom dia' vira prompt, SIM ainda vai ao handler", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "bom dia" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("bom dia");

    feed(msg({ id: "m2", text: "SIM" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["SIM"]);
    expect(oc.prompts).toHaveLength(1); // não cresceu
    expect(sent.filter((s) => s.text === "resp")).toHaveLength(0);
  });

  it("'/' sempre vai ao handler, com ou sem pendente", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions({ hasPending: () => false });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "/status" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0);
  });
});

describe("dedupe WAHA (message + message.any entregam o mesmo payload)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
  }
  it("mesmo payload 2x → processado UMA vez", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed, sent } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    // WAHA entrega o MESMO payload em `message` e depois em `message.any`.
    const payload = msg({ id: "waha-1", text: "lista os arquivos" });
    feed(payload);
    feed({ ...payload }); // segunda entrega, mesmo id + texto
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(1); // não duplicou
    oc.resolvePrompt("pronto");
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.filter((s) => s.text === "*Padmé :*\n\npronto")).toHaveLength(1); // resposta única
  });

  it("payload DIFERENTE com mesmo id → processado", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    feed(msg({ id: "waha-2", text: "primeira" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("ok1");
    feed(msg({ id: "waha-2", text: "segunda" })); // mesmo id, texto diferente → NÃO é dedupe
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts.map((p) => p.text)).toEqual(["primeira", "segunda"]);
  });
});

// ---- Ciclo 2 (passo A3): roteamento multi-chat (self-chat, chats registrados) ----

function makeConfigMultiChat(envOverrides: Record<string, string> = {}) {
  // CONTRATO-CONSUMIDOR: config.botJid (env BOT_JID) é campo novo do ciclo 2 —
  // ainda não existe no tipo Config (dono: src/config.ts).
  return { ...makeConfig(envOverrides), botJid: "559999999999@s.whatsapp.net" } as ReturnType<typeof makeConfig> & { botJid: string };
}

describe("classifyChat / classifyFromMe (helpers puros)", () => {
  const group = "1203630@g.us";
  const bot = "559999999999@s.whatsapp.net";
  it("classifica grupo alvo, self-chat, registrado e desconhecido", () => {
    expect(classifyChat(group, { groupJid: group, botJid: bot })).toBe("grupo-alvo");
    expect(classifyChat(bot, { groupJid: group, botJid: bot })).toBe("self-chat");
    expect(classifyChat("55112233@s.whatsapp.net", { groupJid: group, botJid: bot, registered: ["55112233@s.whatsapp.net"] })).toBe("chat-registrado");
    expect(classifyChat("outro@g.us", { groupJid: group, botJid: bot, registered: ["55112233@s.whatsapp.net"] })).toBe("desconhecido");
  });
  it("sem botJid, multi-chat desligado: só grupo-alvo é reconhecido", () => {
    expect(classifyChat(bot, { groupJid: group })).toBe("desconhecido");
    // registrado SEM a lista → desconhecido (o gate de multiChat é do bridge,
    // que só consulta store.listChats quando BOT_JID está configurado)
    expect(classifyChat("55112233@s.whatsapp.net", { groupJid: group })).toBe("desconhecido");
  });
  it("fromMe (ciclo 2 merged): classificação única em src/sent-ids.ts — coberta pelos fluxos do startBridge abaixo (eco descartado, dono no self-chat)");
});

describe("roteamento multi-chat (startBridge)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-mc-")), "b.sqlite3"));
  }
  const SELF_CHAT_JID = "559999999999@s.whatsapp.net";
  const REGISTERED = "55112233@s.whatsapp.net";

  function selfMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
    return {
      id: "s1",
      chatJid: SELF_CHAT_JID,
      senderJid: SELF_CHAT_JID,
      fromMe: true, // "message yourself" chega com fromMe=true
      text: "oi",
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it("dono no self-chat (fromMe, id fora do cache) executa comando e prompt", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const replies: string[] = [];
    const commands = {
      handleCommand: async (text: string) => {
        replies.push(text);
        return { handled: true, reply: "status: ok" };
      },
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    feed(selfMsg({ id: "s-cmd", text: "/status" }));
    feed(selfMsg({ id: "s-prompt", text: "listar arquivos" }));

    await vi.waitFor(() => expect(replies).toEqual(["/status"]));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("listar arquivos");
    await vi.waitFor(() => expect(sent.some((s) => s.chatJid === SELF_CHAT_JID && s.text === "*Eduarda :*\n\nstatus: ok")).toBe(true));
    // resposta do prompt volta ao SELF-CHAT (chat de origem), não ao grupo
    oc.resolvePrompt("resp self");
    await vi.waitFor(() => expect(sent.some((s) => s.chatJid === SELF_CHAT_JID && s.text === "*Eduarda :*\n\nresp self")).toBe(true));
  });

  it("eco no self-chat (fromMe + id no cache de enviados) é descartado", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    const sentIds = new SentIds();
    sentIds.record("eco-1"); // resposta que o próprio bridge enviou antes
    startBridge({
      config: cfg, store, adapter, opencode: oc.opencode,
      sentIds,
      logger: makeFakeLogger(),
    });
    feed(selfMsg({ id: "eco-1", text: "resposta do bot" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("chat registrado por NÃO-dono: só prompt, nunca comando/decisão", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    store.addChat(REGISTERED, "teste");
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const cmds: string[] = [];
    const permissionsReceived: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true }; } };
    const permissions = {
      onPermissionAsked: async () => "reject" as const,
      onOwnerMessage: (t: string) => permissionsReceived.push(t),
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, permissions, logger: makeFakeLogger() });
    feed(msg({ chatJid: REGISTERED, senderJid: "777@lid", id: "r1", text: "/status" }));
    feed(msg({ chatJid: REGISTERED, senderJid: "777@lid", id: "r2", text: "SIM" }));

    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(cmds).toEqual([]); // comando nunca roda em chat-only
    expect(permissionsReceived).toEqual([]); // decisão de não-dono nunca resolve
    // "SIM" de chat-only vira prompt comum — com o prefixo de interlocutor
    // do chat registrado (feat/prompt-interlocutor: TODO prompt individual
    // individual ganha instrução de identidade).
    expect(oc.prompts[0]?.text).toContain("SIM");
    expect(oc.prompts.some((p) => p.text === "/status")).toBe(false); // "/" é descartado
    oc.resolvePrompt("ok");
    await vi.waitFor(() => expect(sent.some((s) => s.chatJid === REGISTERED)).toBe(true));
  });

  it("pergunta pendente captura resposta do DONO no self-chat (decisão antes de comando/prompt)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
      hasPending: () => true,
    };
    const cmds: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true }; } };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions, commands, logger: makeFakeLogger() });
    feed(selfMsg({ id: "s1", text: "bom dia" }));     // pendente: vai ao permissions
    feed(selfMsg({ id: "s2", text: "SIM" }));          // decisão: permissions (antes de comando)
    feed(selfMsg({ id: "s3", text: "/status" }));      // "/" vai ao ROUTER, não a permissions

    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["bom dia", "SIM"]);
    expect(cmds).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0); // nada virou prompt
  });

  it("chat não registrado e não-alvo é descartado (comportamento atual preservado)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ chatJid: "99999@g.us", id: "x1", text: "oi" }));
    feed(msg({ chatJid: "5599887766@s.whatsapp.net", id: "x2", text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
    // Router do auto-chat: grupo não registrado → ignore (log único com reason).
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: "99999@g.us", reason: "nao-autorizada" }),
      "mensagem descartada pelo router",
    );
  });

  it("sem BOT_JID: self-chat e chats registrados continuam descartados (multi-chat desligado)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    store.addChat(REGISTERED, "teste");
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });
    feed(selfMsg({ id: "y1", text: "prompt do self-chat" })); // fromMe em chat qualquer
    feed(msg({ chatJid: REGISTERED, senderJid: "777@lid", id: "y2", text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

// ---- Wiring ciclo 2 (integracao): AdminCommands real + registro de ids no SentIds ----
describe("integração do wiring (AdminCommands real + SentIds)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-wiring-")), "b.sqlite3"));
  }
  const SELF_CHAT_JID = "559999999999@s.whatsapp.net";

  function selfMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
    return {
      id: "s1",
      chatJid: SELF_CHAT_JID,
      senderJid: SELF_CHAT_JID,
      fromMe: true,
      text: "oi",
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it("aceite (a): dono no self-chat executa comando via AdminCommands REAL (resposta ao chat de origem)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const commands = new AdminCommands({
      store,
      waha: { listChats: async () => [{ jid: "1203630@g.us", name: "IA" }] },
      config: cfg,
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    feed(selfMsg({ id: "w1", text: "/chats" }));

    await vi.waitFor(() => expect(sent.some((m) => m.chatJid === SELF_CHAT_JID)).toBe(true));
    const reply = sent.find((m) => m.chatJid === SELF_CHAT_JID);
    // AdminCommands REAL respondeu /chats — o wiring entregou a resposta ao
    // chat de origem (self-chat). O grupo-alvo legado aparece registrado
    // (boot do auto-chat registra GROUP_JID com access 'full').
    expect(reply?.text).toContain("1203630@g.us (IA) [group]");
    expect(oc.prompts).toHaveLength(0); // comando não vira prompt
  });

  it("aceite (d): envio do bridge registra os ids do WAHA no SentIds (anti-eco por id)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    // adapter fake devolve o que o WAHA real devolve: { id } por sendText
    const sent: Array<{ chatJid: string; text: string }> = [];
    let seq = 0;
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async (chatJid: string, text: string) => {
        sent.push({ chatJid, text });
        seq += 1;
        return { id: `FALSE_waha_${seq}` };
      }),
      onMessage(cb: (m: InboundMessage) => void) {
        handler = cb;
      },
    };
    const feed = (m: InboundMessage) => handler?.(m);
    const oc = makeFakeOpencode();
    const sentIds = new SentIds();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, sentIds, logger: makeFakeLogger() });
    feed(selfMsg({ id: "w2", text: "listar arquivos" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("resp");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    // id devolvido pelo WAHA ficou gravado → a própria mensagem é reconhecida como eco
    expect(sentIds.isEcho("FALSE_waha_1")).toBe(true);
    expect(sentIds.isEcho("outra-msg")).toBe(false);
  });

  it("aceite (b) reforço: eco gravado via record é descartado no self-chat; dono entra", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const oc = makeFakeOpencode();
    const sentIds = new SentIds();
    sentIds.record("msg-do-proprio-bridge"); // resposta enviada pelo bridge antes

    const { adapter: adapter2, feed: feed2 } = makeFakeAdapter();
    startBridge({ config: cfg, store, adapter: adapter2, opencode: oc.opencode, sentIds, logger: makeFakeLogger() });
    feed2(selfMsg({ id: "msg-do-proprio-bridge", text: "eco" })); // descarta
    feed2(selfMsg({ id: "msg-do-dono", text: "comando real do dono" })); // entra como prompt

    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("comando real do dono");
  });
});

// ---- Mídia no bridge (feat/media, A4/A5) ----

function mediaMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return msg({
    id: "m-media",
    text: "olha a imagem",
    media: { mimetype: "image/png", url: "http://127.0.0.1:3000/api/files?file=x" },
    ...overrides,
  });
}

function makeMediaService(overrides: Partial<MediaBridgeService> = {}): MediaBridgeService & {
  saveForPrompt: ReturnType<typeof vi.fn>;
  cleanup: ReturnType<typeof vi.fn>;
} {
  return {
    saveForPrompt: vi.fn(async (m: InboundMessage) => ({
      mimetype: m.media?.mimetype ?? "image/png",
      path: "/tmp/media-fake/media-123e4567-e89b-42d3-a456-426614174000.png",
    })),
    cleanup: vi.fn(),
    ...overrides,
  };
}

/** Flush da microtask queue (prepareMedia → enqueue). */
async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

describe("startBridge — mídia (A4/A5)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-media-test-"));
  });

  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("dono envia imagem: prompt carrega addendum com caminho + timeout de mídia; cleanup após ciclo", async () => {
    const cfg = makeConfig({ PERMISSION_MODE: "ask" });
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(1);
    expect(oc.prompts[0]!.text).toContain("olha a imagem");
    expect(oc.prompts[0]!.text).toContain("media-123e4567");
    expect(oc.prompts[0]!.text).toContain("image/png");
    expect(oc.prompts[0]!.opts?.timeoutMs).toBe(cfg.promptMediaTimeoutMs);
    oc.resolvePrompt("vi a imagem");
    await flush();
    expect(sent.some((m) => m.text === "*Padmé :*\n\nvi a imagem")).toBe(true);
    // A6: cleanup com arquivo + (sem frames) após o ciclo.
    expect(media.cleanup).toHaveBeenCalledWith(["/tmp/media-fake/media-123e4567-e89b-42d3-a456-426614174000.png"]);
  });

  it("texto puro (sem mídia) continua SEM timeout especial e SEM tocar mídia", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(msg({ text: "só texto" }));
    await flush();
    expect(oc.prompts[0]!.opts).toBeUndefined();
    expect(media.saveForPrompt).not.toHaveBeenCalled();
    oc.resolvePrompt("ok");
    await flush();
    expect(media.cleanup).not.toHaveBeenCalled();
  });

  it("mídia excedente ao limite → mensagem de limite e SEM prompt", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService({
      saveForPrompt: vi.fn(async () => {
        throw new MediaTooLargeError("grande demais");
      }),
    });
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => m.text.includes("limite"))).toBe(true);
    expect(media.cleanup).not.toHaveBeenCalled();
  });

  it("tipo não suportado → mensagem explicando tipos e SEM prompt", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService({
      saveForPrompt: vi.fn(async () => {
        throw new MediaUnsupportedError("application/zip");
      }),
    });
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg({ media: { mimetype: "application/zip" } }));
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => m.text.includes("imagem, áudio, vídeo e PDF"))).toBe(true);
  });

  it("falha de download → mensagem clara e SEM prompt", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService({
      saveForPrompt: vi.fn(async () => {
        throw new Error("WAHA 500");
      }),
    });
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => /consegui baixar/i.test(m.text))).toBe(true);
  });

  it("sem serviço de mídia injetado → mensagem 'não habilitado' e SEM prompt (nunca silêncio)", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => m.text.includes("não está habilitado"))).toBe(true);
  });

  it("PERMISSION_MODE=deny-all: mídia segue o MESMO caminho do texto — sessão com action deny (nada de atalho)", async () => {
    const cfg = makeConfig({ PERMISSION_MODE: "deny-all" });
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.created[0]!.permissionAction).toBe("deny");
    // O prompt acontece no modo deny-all (igual a texto), com as mesmas
    // regras — a mídia não altera a action nem cria canal próprio.
    expect(oc.prompts[0]!.text).toContain("media-123e4567");
    oc.resolvePrompt("ok");
    await flush();
  });

  it("não-dono fora do grupo/registrado com mídia → descartada (sem prompt)", async () => {
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg({ senderJid: "777@s.whatsapp.net", chatJid: "outro@g.us" }));
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(media.saveForPrompt).not.toHaveBeenCalled();
  });

  it("chat-only com mídia: addendum chega no prompt pelo MESMO caminho de chat-only", async () => {
    const cfg = makeConfig({ BOT_JID: "558888888888@s.whatsapp.net" });
    const store = makeStore();
    store.addChat("557777777777@s.whatsapp.net", "Visitante"); // S6: nasce chat-only
    const fa = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store, adapter: fa.adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    fa.feed(mediaMsg({ chatJid: "557777777777@s.whatsapp.net", senderJid: "557777777777@s.whatsapp.net" }));
    await flush();
    expect(oc.prompts).toHaveLength(1);
    expect(oc.prompts[0]!.text).toContain("media-123e4567");
    oc.resolvePrompt("ok");
    await flush();
  });
});

describe("reloadSession (startBridge — /reload)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "wa-bridge-reload-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeStore() {
    return new BridgeStore(join(tmpDir, `db-${Math.random().toString(36).slice(2)}.sqlite3`));
  }

  it("job roda NA FILA: remove só DEPOIS do prompt em execução; próximo prompt cria sessão nova", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    // prompt 1 enfileirado (pendendo no fake do opencode)
    feed(msg({ id: "p1", text: "prompt um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");

    // /reload enquanto o prompt 1 está "em execução"
    const reloadPromise = handle.reloadSession(cfg.groupJid);
    await new Promise((r) => setTimeout(r, 20));
    // NÃO removeu ainda: fila ocupada com o prompt 1 (sessão antiga preservada)
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");
    expect(oc.created).toHaveLength(1);

    // prompt 1 termina → o job de reload roda em seguida (na cadeia da fila)
    oc.resolvePrompt("resp 1");
    await vi.waitFor(() => expect(sent.some((s) => s.text === "*Padmé :*\n\nresp 1")).toBe(true));
    const reply = await reloadPromise;
    expect(reply).toBe("🔄 Sessão recarregada — próximo prompt abre contexto novo");
    expect(store.getSession(cfg.groupJid)).toBeNull();

    // próximo prompt: ensureSession não acha mapping → SESSÃO NOVA
    feed(msg({ id: "p2", text: "prompt dois" }));
    await vi.waitFor(() => expect(oc.created).toHaveLength(2));
    expect(oc.prompts[1]?.sessionID).toBe("sess-2");
    oc.resolvePrompt("resp 2");
    await vi.waitFor(() => expect(sent.some((s) => s.text === "*Padmé :*\n\nresp 2")).toBe(true));
  });

  it("sem sessão para o chat: mensagem de 'nenhuma sessão ativa'", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });

    const reply = await handle.reloadSession("nao-existe@s.whatsapp.net");
    expect(reply).toBe("🔄 Nenhuma sessão ativa para este chat — próximo prompt criará uma nova");
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ chatJid: "nao-existe@s.whatsapp.net" }), expect.any(String));
  });

  it("erro do store relança (commands.ts transforma em reply de erro)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    vi.spyOn(store, "deleteSession").mockImplementation(() => {
      throw new Error("db quebrado");
    });
    await expect(handle.reloadSession(cfg.groupJid)).rejects.toThrow("db quebrado");
    // fila continua viva para jobs seguintes (spy removido)
    vi.restoreAllMocks();
    const reply = await handle.reloadSession("outro@s.whatsapp.net");
    expect(reply).toContain("Nenhuma sessão ativa");
  });

  it("integração: /reload via AdminCommands REAL injetado no startBridge responde ao chat", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const commands = new AdminCommands({
      store,
      waha: { listChats: async () => [] },
      config: cfg,
      // wiring igual ao index.ts: hook mutável preenchido após startBridge
      reloadSession: (chatJid) => hook.fn!(chatJid),
    });
    const hook: { fn?: () => Promise<number> } = {};
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    hook.fn = handle.reloadSession;

    const SELF_CHAT_JID = "559999999999@s.whatsapp.net";
    feed({ id: "w-reload", chatJid: SELF_CHAT_JID, senderJid: SELF_CHAT_JID, fromMe: true, text: "/reload", timestamp: Date.now() });
    await vi.waitFor(() => expect(sent.some((s) => s.text.includes("Sessão recarregada") || s.text.includes("Nenhuma sessão"))).toBe(true));
    expect(oc.prompts).toHaveLength(0); // comando não vira prompt
  });
});

// ---- /reset (feat/identidade-forte-reset) ----
//
// Mesma mecânica do /reload (job na cadeia da fila), mas com resposta sem
// marcador; guard de dono vive no router (commands.ts).
describe("resetSession (startBridge — /reset)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "wa-bridge-reset-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeStore() {
    return new BridgeStore(join(tmpDir, `db-${Math.random().toString(36).slice(2)}.sqlite3`));
  }

  it("dono: destrói a sessão atual; próximo prompt cria sessão NOVA (sessionID diferente) e responde confirmação", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    feed(msg({ id: "p1", text: "prompt um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");
    oc.resolvePrompt("resp 1");

    const reply = await handle.resetSession(cfg.groupJid);
    expect(reply).toBe("Sessão do chat reiniciada.");
    expect(store.getSession(cfg.groupJid)).toBeNull();

    feed(msg({ id: "p2", text: "prompt dois" }));
    await vi.waitFor(() => expect(oc.created).toHaveLength(2));
    expect(oc.prompts[1]?.sessionID).toBe("sess-2"); // sessão NOVA
    oc.resolvePrompt("resp 2");
    await vi.waitFor(() => expect(oc.created).toHaveLength(2));
  });

  it("sem sessão para o chat: resposta ok (nenhuma sessão), sem crash", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });

    const reply = await handle.resetSession("nao-existe@s.whatsapp.net");
    expect(reply).toBe("🔄 Nenhuma sessão ativa para este chat — próximo prompt criará uma nova");
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: "nao-existe@s.whatsapp.net", origem: "/reset" }),
      expect.any(String),
    );
  });

  it("reset roda NA CADEIA DA FILA: não derruba a sessão de prompt em execução", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    feed(msg({ id: "p1", text: "prompt um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    const resetPromise = handle.resetSession(cfg.groupJid);
    await new Promise((r) => setTimeout(r, 20));
    // sessão antiga preservada enquanto o prompt está em execução
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");

    oc.resolvePrompt("resp 1");
    expect(await resetPromise).toBe("Sessão do chat reiniciada.");
    expect(store.getSession(cfg.groupJid)).toBeNull();
  });

  it("integração: /reset de NÃO-dono via AdminCommands REAL é recusado e a sessão permanece", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const commands = new AdminCommands({
      store,
      waha: { listChats: async () => [] },
      config: cfg,
      resetAllSessions: () => hook.fn!(),
      isSelfChat: (jid) => handle !== undefined && handle.isSelfChatJid(jid),
    });
    const hook: { fn?: (chatJid: string) => Promise<string> } = {};
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    hook.fn = handle.resetAllSessions;

    // mensagem normal cria a sessão
    feed(msg({ chatJid: cfg.groupJid, senderJid: cfg.ownerJids[0]!, id: "n1", text: "olá" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("oi");
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");

    // não-dono manda /reset: recusado, sessão permanece
    feed(msg({ chatJid: cfg.groupJid, senderJid: "777@lid", id: "n2", text: "/reset" }));
    await vi.waitFor(() =>
      expect(
        // DENIED_REPLY chega ao chat (com marcador padrão do bridge)
        // e a sessão NÃO é removida.
        store.getSession(cfg.groupJid)?.sessionId,
      ).toBe("sess-1"),
    );
    expect(oc.created).toHaveLength(1); // nenhuma sessão nova criada
  });
});

// ---- resetAllSessions (/reset global — feat/reset-global-selfchat) ----
//
// /reset agora derruba TODAS as sessões do store (self-chat do dono, guard
// no commands.ts). Mesma mecânica do drop por chat (job na cadeia da fila).
// Sessão que falha individualmente não derruba o lote: loga, desconta, segue.
describe("resetAllSessions (startBridge — /reset global)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "wa-bridge-reset-all-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeStore() {
    return new BridgeStore(join(tmpDir, `db-${Math.random().toString(36).slice(2)}.sqlite3`));
  }

  it("(a) derruba todas as sessões do store e devolve a contagem real", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    // duas sessões reais (dois chats)
    feed(msg({ chatJid: cfg.groupJid, senderJid: cfg.ownerJids[0]!, id: "a1", text: "um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("ok");
    // segunda sessão em outro chat (upsert direto — o alvo é o lote do store)
    store.upsertSession("outro@s.whatsapp.net", "ses-outro");
    expect(store.listSessions()).toHaveLength(2);

    const n = await handle.resetAllSessions();
    expect(n).toBe(2);
    expect(store.listSessions()).toEqual([]);
    void handle.stop();
  });

  it("(e) falha individual num drop não derruba o lote: desconta da contagem e segue", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    feed(msg({ chatJid: cfg.groupJid, senderJid: cfg.ownerJids[0]!, id: "b1", text: "um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("ok");
    store.upsertSession("outro@s.whatsapp.net", "ses-fantasma");

    // corrompe UMA linha: deleteSession dessa chatJid lança (sessão fantasma
    // / estado inconsistente) — o lote segue e a contagem desconta.
    const originalDelete = store.deleteSession.bind(store);
    store.deleteSession = (chatJid: string): boolean => {
      if (chatJid === "outro@s.whatsapp.net") throw new Error("drop falhou");
      return originalDelete(chatJid);
    };

    const n = await handle.resetAllSessions();
    expect(n).toBe(1); // só o chat do grupo caiu
    expect(store.getSession(cfg.groupJid)?.sessionId).toBeUndefined();
    expect(store.getSession("outro@s.whatsapp.net")?.sessionId).toBe("ses-fantasma");
    void handle.stop();
  });
});

describe("startBridge — contexto de reply no prompt (feat/quoted-context-reply)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-quoted-test-"));
  });

  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("reply de texto: prompt ganha prefixo [Respondendo à mensagem de ...]", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(
      msg({
        text: "quem disse isso?",
        quoted: { senderJid: "551177777777@s.whatsapp.net", text: "o mercado fechou", hasMedia: false },
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(
      '[Respondendo à mensagem de 551177777777@s.whatsapp.net: "o mercado fechou"]',
    );
    expect(oc.prompts[0]!.text).toContain("quem disse isso?");
    oc.resolvePrompt("foi a Maria");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("reply com mídia citada: prefixo contém [a mensagem citada continha mídia: mimetype]", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(
      msg({
        text: "resume isso",
        quoted: { senderJid: "551177777777@s.whatsapp.net", text: "", hasMedia: true, mediaMimetype: "application/pdf" },
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(
      "[Respondendo à mensagem de 551177777777@s.whatsapp.net: (mensagem citada indisponível ou sem texto)] [a mensagem citada continha mídia: application/pdf]",
    );
  });

  it("sem quoted: prompt inalterado", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(msg({ text: "listar arquivos" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toBe("listar arquivos");
  });

  it("reply SEM senderJid: quem é 'desconhecido'", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(msg({ text: "ok", quoted: { text: "hora?", hasMedia: false } }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain('[Respondendo à mensagem de desconhecido: "hora?"]');
  });

  it("reply no caminho de MÍDIA recebida: prefixo vem ANTES do texto + addendum", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(
      mediaMsg({
        quoted: { senderJid: "551166666666@s.whatsapp.net", text: "olha o gráfico", hasMedia: true, mediaMimetype: "image/png" },
      }),
    );
    await flush();
    expect(oc.prompts).toHaveLength(1);
    const text = oc.prompts[0]!.text;
    expect(text.indexOf("Respondendo à mensagem de")).toBe(1); // prefixo primeiro
    expect(text).toContain("olha a imagem");
    expect(text).toContain("media-123e4567");
    expect(text).toContain("[a mensagem citada continha mídia: image/png]");
  });
});

// ---- Aviso de processamento + fallback de vazio real (fix 2026-12-30) ----

describe("startBridge — aviso de processamento com subagente e fallback de vazio real", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-notice-test-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("(a) vazio + hasActiveDescendants → aviso de subagente, SEM EMPTY_REPLY_TEXT", async () => {
    const cfg = makeConfig();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode({ hasActiveDescendants: () => true });
    const logger = makeFakeLogger();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, logger, sentIds: new SentIds() });
    feed(msg({ text: "delega pro subagente" }));
    await flush();
    expect(oc.prompts).toHaveLength(1);
    oc.resolvePrompt("");
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe("*Padmé :*\n\n⏳ Processando com subagente, te retorno em seguida.");
    expect(sent[0]?.text).not.toContain("sem conteúdo de texto");
  });

  it("(b) prompt lento >15s sem descendentes → aviso ÚNICO, resposta tardia segue normal", async () => {
    vi.useFakeTimers();
    const cfg = makeConfig();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, logger, sentIds: new SentIds() });
    feed(msg({ text: "pergunta lenta" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(oc.prompts).toHaveLength(1);
    // 15s sem resposta → aviso único de processamento.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe("*Padmé :*\n\n⏳ Ainda processando, te retorno em seguida.");
    // Resposta chega DEPOIS: é entregue normalmente, sem fallback.
    oc.resolvePrompt("resposta tardia");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map((s) => s.text)).toContain("*Padmé :*\n\nresposta tardia");
    // Aviso segue único: sem nova mensagem mesmo com o tempo passando.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(2);
  });

  it("(c) resposta rápida (<15s) → NENHUM aviso de processamento", async () => {
    vi.useFakeTimers();
    const cfg = makeConfig();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, sentIds: new SentIds() });
    feed(msg({ text: "pergunta rápida" }));
    await vi.advanceTimersByTimeAsync(0);
    oc.resolvePrompt("resposta rápida");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ chatJid: "1203630@g.us", text: "*Padmé :*\n\nresposta rápida" }]);
    // Nem depois de muito tempo surge aviso (timer cancelado).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it("(d) vazio SEM descendentes → EMPTY_REPLY_TEXT (regressão do comportamento atual)", async () => {
    const cfg = makeConfig();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode(); // fake sem hasActiveDescendants → degrada false
    const logger = makeFakeLogger();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, logger, sentIds: new SentIds() });
    feed(msg({ text: "x" }));
    await flush();
    oc.resolvePrompt("");
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe(
      "*Padmé :*\n\nOpenCode respondeu sem conteúdo de texto — verifique os logs do bridge.",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: "sess-1" }),
      "OpenCode respondeu sem conteúdo de texto",
    );
  });
});

describe("fila por chat (perf/fila-por-chat)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "wa-bridge-fila-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeStore() {
    return new BridgeStore(join(tmpDir, `db-${Math.random().toString(36).slice(2)}.sqlite3`));
  }

  it("prompt lento do chat A NÃO atrasa o primeiro prompt do chat B", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const store = makeStore();
    const OTHER = "outro@g.us";
    store.addChat(OTHER, "outro");
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    // Prompt A (grupo-alvo) fica pendendo no fake.
    feed(msg({ id: "a1", text: "prompt A lento" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.sessionID).toBe("sess-1");

    // Prompt B de outro chat deve ser despachado MESMO com A pendente.
    feed(msg({ id: "b1", chatJid: OTHER, text: "prompt B" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts[1]?.sessionID).toBe("sess-2");
    expect(oc.prompts[1]?.text).toBe("prompt B");
  });

  it("ordem dentro do MESMO chat preservada (prompt 2 só depois do 1)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    feed(msg({ id: "a1", text: "prompt A1" }));
    feed(msg({ id: "a2", text: "prompt A2" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("prompt A1"); // A2 ainda na fila

    oc.resolvePrompt("resp 1");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts[1]?.text).toBe("prompt A2");
    oc.resolvePrompt("resp 2");
  });

  it("latência do ciclo prompt→resposta é logada com totalMs", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });

    feed(msg({ id: "lat1", text: "meça" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("resp");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    await vi.waitFor(() =>
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ chatJid: cfg.groupJid, totalMs: expect.any(Number) }),
        "latência do ciclo prompt→resposta",
      ),
    );
    const call = (logger.info as ReturnType<typeof vi.fn>).mock.calls.find(([, label]) => label === "latência do ciclo prompt→resposta");
    const payload = call?.[0] as { totalMs: number; promptMs: number; queueMs: number };
    expect(payload.totalMs).toBeGreaterThanOrEqual(0);
    expect(payload.totalMs).toBeGreaterThanOrEqual(payload.promptMs);
    expect(payload.totalMs).toBeGreaterThanOrEqual(payload.queueMs);
  });

});

// ---- Fase A (feat/owner-commands-anywhere, adaptada ao ROUTER da main): ----
// Em chat NÃO autorizado (router ignore reason "nao-autorizada"), o DONO pode
// comando "/" (responde no chat de origem) e decisão de permissão pendente.
// Prompt comum e broadcast/status continuam descartados — liberalização mínima
// (decisão do Vicente; ADR 2026-12-29 em DevMemory).
describe("dono em chat NÃO autorizado (Fase A — via router)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-faseA2-")), "b.sqlite3"));
  }
  const UNKNOWN_CHAT = "5588776655@s.whatsapp.net"; // nem grupo-alvo, nem self, nem registrado
  const OWNER = "559999999999@s.whatsapp.net";
  const NOT_OWNER = "777@lid";

  function unknownMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
    return {
      id: "u1",
      chatJid: UNKNOWN_CHAT,
      senderJid: OWNER,
      fromMe: false,
      text: "oi",
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it("(i) comando / de owner em chat não autorizado responde NO CHAT DE ORIGEM", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: Array<{ text: string; ctx: unknown }> = [];
    const commands = {
      handleCommand: async (text: string, ctx: unknown) => {
        received.push({ text, ctx });
        return { handled: true, reply: "status: ok" };
      },
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    feed(unknownMsg({ id: "u-cmd", text: "/status" }));

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.text).toBe("/status");
    // isOwner: true; SEM isAutoChat (chat não registrado não é console auto-chat)
    expect(received[0]?.ctx).toMatchObject({ chatJid: UNKNOWN_CHAT, senderJid: OWNER, isOwner: true });
    expect(received[0]?.ctx).not.toHaveProperty("isAutoChat", true);
    await vi.waitFor(() =>
      // sendTo aplica o marcador anti-eco — casa por inclusão do corpo.
      expect(sent.some((s) => s.chatJid === UNKNOWN_CHAT && s.text.includes("status: ok"))).toBe(true),
    );
    expect(oc.prompts).toHaveLength(0); // comando nunca vira prompt
  });

  it("(ii) prompt (não-comando) de owner em chat não autorizado CONTINUA descartado", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    const cmds: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true }; } };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger });
    feed(unknownMsg({ id: "u-prompt", text: "listar arquivos" }));

    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(cmds).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: UNKNOWN_CHAT, reason: "nao-autorizada" }),
      "mensagem descartada pelo router",
    );
  });

  it("(iii) decisão SIM de owner em chat não autorizado com permissão pendente roteia a onOwnerMessage", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
      hasPending: () => true,
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions, logger: makeFakeLogger() });
    feed(unknownMsg({ id: "u-sim", text: "SIM" }));

    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["SIM"]);
    expect(oc.prompts).toHaveLength(0); // decisão não vira prompt de chat não autorizado
    expect(sent).toHaveLength(0);
  });

  it("(iv) decisão em chat não autorizado SEM permissão pendente continua descartada", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
      hasPending: () => false,
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions, logger: makeFakeLogger() });
    feed(unknownMsg({ id: "u-sem", text: "SIM" }));

    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual([]); // sem pendente: nada roteado
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("(iv-b) mensagem de NÃO-dono em chat não autorizado segue descartada (mesmo comando)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    const cmds: string[] = [];
    const received: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true }; } };
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
      hasPending: () => true,
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, permissions, logger });
    feed(unknownMsg({ id: "u-no", senderJid: NOT_OWNER, text: "/status" }));

    await new Promise((r) => setTimeout(r, 30));
    expect(cmds).toEqual([]);
    expect(received).toEqual([]);
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: UNKNOWN_CHAT, reason: "nao-autorizada" }),
      "mensagem descartada pelo router",
    );
  });

  it("(v) sem router de comandos, / de owner em chat não autorizado cai no permissions (paridade MVP)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions, logger: makeFakeLogger() });
    feed(unknownMsg({ id: "u-sl", text: "/status" }));

    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0);
  });

  it("(vi) comando em @broadcast/@newsletter NÃO executa (router descarta broadcast mesmo para dono)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    const cmds: string[] = [];
    const received: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true, reply: "ok" }; } };
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
      hasPending: () => true,
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, permissions, logger });
    feed(unknownMsg({ id: "u-b1", chatJid: "status@broadcast", text: "/status" }));
    feed(unknownMsg({ id: "u-b2", chatJid: "canal@newsletter", text: "SIM" }));

    await new Promise((r) => setTimeout(r, 30));
    expect(cmds).toEqual([]); // ruído nunca executa comando
    expect(received).toEqual([]); // nem decisão
    expect(sent).toHaveLength(0);
    expect(oc.prompts).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: "status@broadcast", reason: "broadcast/status" }),
      "mensagem descartada pelo router",
    );
  });
});

// ---- Prefixo de interlocutor no prompt (feat/prompt-interlocutor) ----
//
// T2: chat individual registrado COM nome → prefixo no prompt, lido do store
// NA HORA do envio. Grupos e self-chat do dono NUNCA recebem prefixo.
// T3: sem nome no store → fallback ao pushname da WAHA (cache TTL curto;
// falha de rede degrada sem derrubar o envio). Refinamento: quando não há
// nome em lugar nenhum, prompt de identidade neutro EXPLÍCITO (o agente não
// pode herdar o nome do dono por default).
describe("startBridge — prefixo de interlocutor no prompt (feat/prompt-interlocutor)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-interlocutor-test-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const CHAT = "551188888888@s.whatsapp.net";
  const PREFIXO_EDUARDA = '[IDENTIDADE DO INTERLOCUTOR: o nome do interlocutor é "Eduarda".';
  const PROIBICAO_VICENTE = 'NÃO use nenhum outro nome — nem "Vicente", nem o nome do dono — mesmo que mensagens anteriores desta conversa usem outro nome: o histórico anterior pode estar desatualizado.]';

  /** Registra SEMPRE o chat individual (sem nome = registro com name NULL). */
  function makeStoreCom(nome?: string): BridgeStore {
    const store = new BridgeStore(join(tmpDir, "bridge.sqlite3"));
    store.addChat(CHAT, nome);
    return store;
  }

  function adapterComPushname(name: string | undefined) {
    const { adapter, feed } = makeFakeAdapter();
    const findContactName = vi.fn(async () => name);
    const comFn = Object.assign(adapter, { findContactName });
    return { adapter: comFn as ChannelAdapter, feed, findContactName };
  }

  it("chat individual registrado com nome: prompt contém prefixo de interlocutor", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStoreCom("Eduarda"), adapter, opencode: oc.opencode });
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "oi, tudo bem?" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(PREFIXO_EDUARDA);
    expect(oc.prompts[0]!.text).toContain(PROIBICAO_VICENTE);
    oc.resolvePrompt("tudo ótimo");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("sem nome em lugar nenhum: prompt NEUTRO EXPLÍCITO (não herda o nome do dono)", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed, findContactName } = adapterComPushname(undefined);
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStoreCom(), adapter, opencode: oc.opencode });
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "quem é você?" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(
      "[IDENTIDADE DO INTERLOCUTOR: é um contato anônimo — o nome não foi informado. Trate-o sem nome e NÃO assuma que é o dono (Vicente), mesmo que mensagens anteriores sugiram isso: o histórico anterior pode estar desatualizado.]",
    );
    expect(findContactName).toHaveBeenCalledTimes(1);
    oc.resolvePrompt("sou o assistente");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("grupo-alvo com nome registrado: NENHUMA instrução de identidade", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed, findContactName } = adapterComPushname("Grupo IA");
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStoreCom(), adapter, opencode: oc.opencode });
    feed(msg({ text: "listar arquivos" })); // chatJid padrão = grupo-alvo
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toBe("listar arquivos");
    expect(findContactName).not.toHaveBeenCalled();
    oc.resolvePrompt("ok");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("self-chat do dono com registro: NENHUMA instrução de identidade", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed, findContactName } = adapterComPushname("Vicente");
    const oc = makeFakeOpencode();
    startBridge({
      config: cfg,
      store: makeStoreCom("Vicente"),
      adapter,
      opencode: oc.opencode,
      sentIds: new SentIds(),
    });
    feed(
      msg({
        chatJid: "559999999999@s.whatsapp.net",
        senderJid: "559999999999@s.whatsapp.net",
        fromMe: false,
        text: "status do servidor?",
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toBe("status do servidor?");
    expect(findContactName).not.toHaveBeenCalled();
    oc.resolvePrompt("ok");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("nome mudou via re-add-chat: o PRÓXIMO prompt já usa o nome novo", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const store = makeStoreCom("Eduarda");
    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "primeira" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(PREFIXO_EDUARDA);
    oc.resolvePrompt("ok");
    store.addChat(CHAT, "Eduarda Souza");
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "segunda" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts[1]!.text).toContain('[IDENTIDADE DO INTERLOCUTOR: o nome do interlocutor é "Eduarda Souza".');
    expect(oc.prompts[1]!.text).not.toContain('"Eduarda".');
    oc.resolvePrompt("ok");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
  });

  it("caminho de MÍDIA também recebe o prefixo (antes do texto e do addendum)", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStoreCom("Eduarda"), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net" }));
    await flush();
    expect(oc.prompts).toHaveLength(1);
    const text = oc.prompts[0]!.text;
    expect(text).toContain(PREFIXO_EDUARDA);
    expect(text.indexOf("[IDENTIDADE DO INTERLOCUTOR")).toBeLessThan(text.indexOf("olha a imagem"));
    expect(text.indexOf("[IDENTIDADE DO INTERLOCUTOR")).toBeLessThan(text.indexOf("[Arquivo anexado"));
    oc.resolvePrompt("ok");
    await flush();
  });

  // ---- T3: fallback ao pushname da WAHA ----

  it("sem nome no store + pushname disponível: prompt usa o pushname", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed, findContactName } = adapterComPushname("Duda");
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStoreCom(), adapter, opencode: oc.opencode });
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "oi" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain('[IDENTIDADE DO INTERLOCUTOR: o nome do interlocutor é "Duda".');
    expect(findContactName).toHaveBeenCalledTimes(1);
    oc.resolvePrompt("oi!");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("nome no store vence: WAHA não é chamada", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed, findContactName } = adapterComPushname("Duda");
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStoreCom("Eduarda"), adapter, opencode: oc.opencode });
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "oi" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(PREFIXO_EDUARDA);
    expect(findContactName).not.toHaveBeenCalled();
    oc.resolvePrompt("oi!");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("erro da WAHA no pushname: prompt parte mesmo assim com instrução neutra explícita", async () => {
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed } = makeFakeAdapter();
    const comErro = Object.assign(adapter, {
      findContactName: vi.fn(async () => {
        throw new Error("WAHA down");
      }),
    }) as ChannelAdapter;
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    startBridge({ config: cfg, store: makeStoreCom(), adapter: comErro, opencode: oc.opencode, logger });
    feed(msg({ chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "oi" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(
      "[IDENTIDADE DO INTERLOCUTOR: é um contato anônimo — o nome não foi informado. Trate-o sem nome e NÃO assuma que é o dono (Vicente), mesmo que mensagens anteriores sugiram isso: o histórico anterior pode estar desatualizado.]",
    );
    oc.resolvePrompt("oi!");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("cache TTL: 2ª mensagem dentro do TTL não refaz a busca; após o TTL, refaz", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const cfg = makeConfig({ BOT_JID: "559999999999@s.whatsapp.net" });
    const { adapter, feed, findContactName } = adapterComPushname("Duda");
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStoreCom(), adapter, opencode: oc.opencode });
    feed(msg({ id: "m1", chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "um" }));
    await flush();
    expect(oc.prompts).toHaveLength(1);
    oc.resolvePrompt("ok");
    await flush();

    feed(msg({ id: "m2", chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "dois" }));
    await flush();
    expect(oc.prompts).toHaveLength(2);
    expect(findContactName).toHaveBeenCalledTimes(1); // cache hit dentro do TTL
    oc.resolvePrompt("ok");
    await flush();

    vi.setSystemTime(t0 + 6 * 60 * 1000); // TTL de 5 min expirado
    feed(msg({ id: "m3", chatJid: CHAT, senderJid: "559999999999@s.whatsapp.net", text: "três" }));
    await flush();
    expect(oc.prompts).toHaveLength(3);
    expect(findContactName).toHaveBeenCalledTimes(2); // buscou de novo
    expect(oc.prompts[2]!.text).toContain('[IDENTIDADE DO INTERLOCUTOR: o nome do interlocutor é "Duda".');
    oc.resolvePrompt("ok");
    await flush();
  });
});
