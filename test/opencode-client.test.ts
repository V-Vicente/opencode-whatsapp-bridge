// Testes do cliente OpenCode real (spike A1): rotas /api/*, prompt {text},
// evento permission.asked (payload em data) e filtro por sessionID próprio.
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PermissionEvent } from "../src/types.js";

import { OpencodeHttpClient, permissionEventFromAsked } from "../src/index.js";

type Req = { url: string; method: string; body?: unknown; headers?: Record<string, string> };

function sseStream(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(l + "\n"));
      controller.close();
    },
  });
}

function makeFetch(responses: Array<Response | ((url: string, body: unknown) => Response)> = []) {
  const calls: Req[] = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method: init?.method ?? "GET", body, headers: init?.headers as Record<string, string> });
    const r = responses.shift();
    if (typeof r === "function") return r(url, body);
    return (
      r ??
      new Response(JSON.stringify({ id: "ses_x" }), { status: 200 })
    );
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const AUTH = { username: "opencode", password: "pw" };

describe("OpencodeHttpClient (spike A1)", () => {
  afterEach(() => vi.useRealTimers());

  it("createSession: POST /api/session — modo ask NÃO envia campo permissions (ciclo 2, spike S2)", async () => {
    const { impl, calls } = makeFetch();
    const client = new OpencodeHttpClient("http://127.0.0.1:4096", AUTH, impl);
    const { sessionID } = await client.createSession({ permissionAction: "ask" });
    expect(sessionID).toBe("ses_x");
    expect(calls[0]?.url).toBe("http://127.0.0.1:4096/api/session");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers?.authorization).toMatch(/^Basic /);
    expect(calls[0]?.body).toEqual({});
  });

  it("createSession: effect deny/allow conforme PERMISSION_MODE", async () => {
    for (const [action, effect] of [
      ["deny", "deny"],
      ["allow", "allow"],
    ] as const) {
      const { impl, calls } = makeFetch();
      const client = new OpencodeHttpClient("http://h", AUTH, impl);
      await client.createSession({ permissionAction: action });
      expect(calls[0]?.body).toEqual({
        permissions: [{ action: "*", resource: "*", effect }],
      });
    }
  });

  it("prompt: POST /api/session/{id}/prompt com {text} (não parts)", async () => {
    const { impl, calls } = makeFetch();
    // Novo fluxo (E2E real): resposta chega via SSE; sem stream com eventos,
    // resolve vazio no timeout curto.
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 30 });
    await client.prompt("ses_1", [{ type: "text", text: "listar arquivos" }]);
    expect(calls[1]?.url).toBe("http://h/api/session/ses_1/prompt");
    expect(calls[1]?.body).toEqual({ text: "listar arquivos" });
    // Stream de eventos foi aberto antes do POST (não perder eventos).
    expect(calls[0]?.url).toBe("http://h/api/event");
  });

  it("prompt com várias parts junta o texto", async () => {
    const { impl, calls } = makeFetch();
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 30 });
    await client.prompt("s", [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ]);
    expect(calls[1]?.body).toEqual({ text: "a\nb" });
  });

  it("respondPermission: POST /api/session/{sid}/permission/{rid}/reply {decision}", async () => {
    const { impl, calls } = makeFetch([new Response(null, { status: 204 })]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    await client.respondPermission("ses_1", "per_1", "once");
    expect(calls[0]?.url).toBe("http://h/api/session/ses_1/permission/per_1/reply");
    expect(calls[0]?.body).toEqual({ decision: "once" });
  });

  it("respondPermission com erro HTTP lança", async () => {
    const { impl } = makeFetch([new Response(null, { status: 400 })]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    await expect(client.respondPermission("s", "p", "reject")).rejects.toThrow(/400/);
  });

  it("subscribe: mapeia permission.asked (data → PermissionEvent) de sessão própria", async () => {
    const event = {
      id: "evt_1",
      type: "permission.asked",
      data: {
        id: "per_1",
        sessionID: "ses_x",
        action: "shell",
        resources: ["echo teste"],
        save: ["echo *"],
        source: { type: "tool", messageID: "msg_1", id: "call_1" },
      },
    };
    const { impl, calls } = makeFetch([
      new Response(JSON.stringify({ id: "ses_x" }), { status: 200 }),
      new Response(sseStream([`data: ${JSON.stringify(event)}`]), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    await client.createSession({ permissionAction: "ask" }); // registra ses_x
    const got: unknown[] = [];
    client.subscribe((ev) => got.push(ev));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toEqual({
      permissionID: "per_1",
      sessionID: "ses_x",
      action: "shell",
      resources: ["echo teste"],
      save: ["echo *"],
    });
    // SSE em GET /api/event
    expect(calls[1]?.url).toBe("http://h/api/event");
  });

  it("regressão: markOwnSession registra sessão reusada e permission.asked dela é despachado", async () => {
    const event = {
      id: "evt_reuso",
      type: "permission.asked",
      data: { id: "per_reuso", sessionID: "ses_reusada", action: "shell", resources: ["ls"] },
    };
    const { impl, calls } = makeFetch([
      // SEM createSession: o restart do bridge reusa a sessão do store.
      new Response(sseStream([`data: ${JSON.stringify(event)}`]), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    client.markOwnSession("ses_reusada");
    const got: unknown[] = [];
    client.subscribe((ev) => got.push(ev));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ permissionID: "per_reuso", sessionID: "ses_reusada" });
    expect(calls[0]?.url).toBe("http://h/api/event");
  });

  it("subscribe: ignora permission.asked de sessão que o bridge não criou (stream global)", async () => {
    const event = {
      id: "evt_2",
      type: "permission.asked",
      data: { id: "per_2", sessionID: "ses_cli_local", action: "shell", resources: ["rm -rf /"] },
    };
    const { impl } = makeFetch([
      new Response(sseStream([`data: ${JSON.stringify(event)}`]), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    const got: unknown[] = [];
    client.subscribe((ev) => got.push(ev));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([]); // sessão do CLI local do usuário: não despacha
  });

  it("subscribe: ignora outros tipos de evento e linhas inválidas", async () => {
    const lines = [
      "data: not json",
      `data: ${JSON.stringify({ type: "permission.replied", data: { sessionID: "ses_x" } })}`,
      `data: ${JSON.stringify({ type: "permission.asked", data: { id: "per_3", sessionID: "ses_x", action: "bash", resources: ["ls"] } })}`,
    ];
    const { impl } = makeFetch([
      new Response(JSON.stringify({ id: "ses_x" }), { status: 200 }),
      new Response(sseStream(lines), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    await client.createSession({ permissionAction: "ask" });
    const got: unknown[] = [];
    client.subscribe((ev) => got.push(ev));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ permissionID: "per_3", action: "bash" });
  });
});

describe("permissionEventFromAsked", () => {
  it("mapeia id → permissionID e filtra tipos estranhos", () => {
    const ev = permissionEventFromAsked({
      id: "per_9",
      sessionID: "ses_9",
      action: "shell",
      resources: ["echo oi", 42],
      save: ["echo *"],
    });
    expect(ev).toEqual({
      permissionID: "per_9",
      sessionID: "ses_9",
      action: "shell",
      resources: ["echo oi"],
      save: ["echo *"],
    });
  });

  it("defensivo: payload vazio não quebra", () => {
    const ev = permissionEventFromAsked({});
    expect(ev).toEqual({ permissionID: "", sessionID: "", action: "", resources: [] });
    expect(ev.save).toBeUndefined();
  });
});

// Envelope SSE real do opencode 2.4.4 (captura de produção 2026-12-18):
// {id, created, type, location:{directory}, data:{...}, durable:{aggregateID, seq, version}}
function sseLine(type: string, data: Record<string, unknown>): string {
  return "data: " + JSON.stringify({ id: "evt", created: 0, type, location: { directory: "/p" }, data });
}

describe("prompt via SSE — contrato real 2.4.4 (session.text.* + session.execution.*)", () => {
  // E2E real: POST /prompt responde 200 com o registro do prompt do USUÁRIO
  // ({data:{id,type:"user"}}), SEM parts. A resposta do assistente chega no
  // stream GET /api/event: session.text.started/delta/ended por parte e o
  // fim do ciclo em session.execution.succeeded (NÃO existem message.part.updated
  // nem session.idle no stream 2.4.4).
  const USER_RECORD = { data: { id: "msg_user", type: "user", delivery: "steer" } };

  it("prompt: acumula session.text.ended e resolve em session.execution.succeeded, em ordem de ordinal", async () => {
    const lines = [
      sseLine("session.text.started", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0 }),
      sseLine("session.text.delta", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0, delta: "Ol" }),
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0, text: "Olá!" }),
      sseLine("session.text.started", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 1 }),
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 1, text: "Feito." }),
      sseLine("session.execution.succeeded", { sessionID: "ses_1" }),
    ];
    const { impl, calls } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 5_000 });
    const parts = await client.prompt("ses_1", [{ type: "text", text: "listar arquivos" }]);
    // Partes de texto na ordem do ordinal, texto FINAL de cada ended.
    expect(parts).toEqual([{ type: "text", text: "Olá!" }, { type: "text", text: "Feito." }]);
    // POST manda {text}; corpo da resposta NÃO é usado (registro do usuário).
    expect(calls[1]?.url).toBe("http://h/api/session/ses_1/prompt");
    expect(calls[1]?.body).toEqual({ text: "listar arquivos" });
  });

  it("prompt: session.execution.failed resolve com o que acumulou (não trava o timeout)", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0, text: "parcial antes do erro" }),
      sseLine("session.execution.failed", { sessionID: "ses_1" }),
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 60_000 });
    const t0 = Date.now();
    const parts = await client.prompt("ses_1", [{ type: "text", text: "x" }]);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(parts).toEqual([{ type: "text", text: "parcial antes do erro" }]);
  });

  it("prompt: session.execution.interrupted resolve com o que acumulou", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0, text: "começou" }),
      sseLine("session.execution.interrupted", { sessionID: "ses_1" }),
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 60_000 });
    const parts = await client.prompt("ses_1", [{ type: "text", text: "x" }]);
    expect(parts).toEqual([{ type: "text", text: "começou" }]);
  });

  it("prompt: timeout resolve com as partes parciais acumuladas (sem execution.*)", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0, text: "parcial" }),
      // NUNCA chega session.execution.*
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 40 });
    const parts = await client.prompt("ses_1", [{ type: "text", text: "x" }]);
    expect(parts).toEqual([{ type: "text", text: "parcial" }]);
  });

  it("prompt: eventos de OUTRA sessionID são ignorados (stream global)", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_outro", assistantMessageID: "msg_x", ordinal: 0, text: "de outra sessão" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_outro" }),
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 40 });
    const parts = await client.prompt("ses_1", [{ type: "text", text: "x" }]);
    expect(parts).toEqual([]); // nada acumulado: execution de outra sessão não resolve antes
  });

  it("prompt: ended sem texto/dados estranhos não quebra (defensivo)", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 0 }),
      sseLine("session.text.ended", { sessionID: "ses_1", assistantMessageID: "msg_b", ordinal: 1, text: "ok" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_1" }),
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 5_000 });
    const parts = await client.prompt("ses_1", [{ type: "text", text: "x" }]);
    expect(parts).toEqual([{ type: "text", text: "ok" }]); // parte sem text vira "" e é descartada
  });

  it("permissions e prompt compartilham o MESMO stream /api/event (uma única conexão)", async () => {
    const lines = [
      sseLine("permission.asked", { id: "per_1", sessionID: "ses_x", action: "shell", resources: ["ls"] }),
      sseLine("session.text.ended", { sessionID: "ses_p", assistantMessageID: "msg_a", ordinal: 0, text: "pronto" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_p" }),
    ];
    // Ordem determinística das chamadas: createSession → /api/event → POST prompt.
    const { impl, calls } = makeFetch([
      new Response(JSON.stringify({ id: "ses_x" }), { status: 200 }),
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify(USER_RECORD), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 5_000 });
    await client.createSession({ permissionAction: "ask" });
    const got: unknown[] = [];
    client.subscribe((ev) => got.push(ev));
    const parts = await client.prompt("ses_p", [{ type: "text", text: "x" }]);
    expect(parts).toEqual([{ type: "text", text: "pronto" }]);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ permissionID: "per_1", sessionID: "ses_x" });
    // UMA ÚNICA conexão SSE, mesmo com prompt em andamento:
    const eventCalls = calls.filter((c) => c.url.endsWith("/api/event"));
    expect(eventCalls).toHaveLength(1);
  });
});

// ---- onIdleReply: entrega de background result (bug de produção 2026-12-18) ----
// O subagente termina; a sessão PAI roda de novo (síntese) SEM prompt ativo do
// bridge — o listener temporário de prompt() já se removeu. O listener
// persistente de onIdleReply é quem entrega o texto via callback.

describe("onIdleReply (background result)", () => {
  function idleClient(lines: string[]) {
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    return client;
  }

  it("idle: texto pós-prompt (background result) é entregue via callback em session.execution.succeeded", async () => {
    const client = idleClient([
      sseLine("session.text.ended", { sessionID: "ses_pai", assistantMessageID: "msg_a", ordinal: 0, text: "Segunda" }),
      sseLine("session.text.ended", { sessionID: "ses_pai", assistantMessageID: "msg_a", ordinal: 1, text: "parte final." }),
      sseLine("session.execution.succeeded", { sessionID: "ses_pai" }),
    ]);
    client.markOwnSession("ses_pai");
    const got: Array<{ sessionID: string; text: string }> = [];
    client.onIdleReply((r) => got.push({ sessionID: r.sessionID, text: r.text }));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toEqual({ sessionID: "ses_pai", text: "Segunda\nparte final." });
  });

  it("idle: ignora sessão com prompt ativo (sem duplicação)", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_ativa", assistantMessageID: "msg_a", ordinal: 0, text: "resposta do prompt" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_ativa" }),
    ];
    // SSE contendo o ciclo inteiro + POST /prompt respondendo o registro do usuário.
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify({ data: { id: "msg_user", type: "user" } }), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 5_000 });
    client.markOwnSession("ses_ativa");
    const got: unknown[] = [];
    client.onIdleReply(() => got.push("cb"));
    // Prompt em andamento: execution.succeeded NÃO dispara o callback idle.
    const parts = await client.prompt("ses_ativa", [{ type: "text", text: "x" }]);
    expect(parts).toEqual([{ type: "text", text: "resposta do prompt" }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([]);
  });

  it("idle: ignora sessão fora de ownSessions", async () => {
    const client = idleClient([
      sseLine("session.text.ended", { sessionID: "ses_cli_local", assistantMessageID: "msg_a", ordinal: 0, text: "CLI do usuário" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_cli_local" }),
    ]);
    const got: unknown[] = [];
    client.onIdleReply(() => got.push("cb"));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([]);
  });

  it("idle: subagente fora de ownSessions — filho entrega (rootSessionID, texto, agent) após o PAI resolver vazio (bug 2026-12-30, cenário real)", async () => {
    // Cenário real: pai ses_pai (prompt ativo) delega em background e termina
    // idle ANTES do filho. O prompt do pai resolve com parts vazios; DEPOIS a
    // sessão FILHO (desconhecida) emite text.ended + execution.succeeded.
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_filho", assistantMessageID: "msg_f1", ordinal: 0, text: "Plano" }),
      sseLine("session.text.ended", { sessionID: "ses_filho", assistantMessageID: "msg_f1", ordinal: 1, text: "completo." }),
      sseLine("session.execution.succeeded", { sessionID: "ses_filho" }),
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
      new Response(JSON.stringify({ data: { id: "msg_user", type: "user" } }), { status: 200 }),
    ]);
    // Timeout curto: o ciclo do PAI resolve vazio no timeout (não há
    // execution.* do pai no stream — só o filho emite, como em produção).
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { promptTimeoutMs: 50 });
    client.markOwnSession("ses_pai");
    // Cadeia: ses_filho → ses_pai (raiz própria), agent do filho.
    const original = (client as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    (client as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (url, init) => {
      if (url.includes("/api/session/ses_filho")) {
        return sessionResponse({ id: "ses_filho", parentID: "ses_pai", agent: "agro/coelhos" });
      }
      return original(url, init);
    };
    const got: Array<{ sessionID: string; rootSessionID: string; text: string; agent?: string }> = [];
    client.onIdleReply((r) => got.push({ sessionID: r.sessionID, rootSessionID: r.rootSessionID, text: r.text, agent: r.agent }));
    // 1) Prompt do pai resolve SEM texto (ciclo do pai termina antes do filho).
    const promptPromise = client.prompt("ses_pai", [{ type: "text", text: "delega" }]);
    const parts = await promptPromise;
    expect(parts).toEqual([]); // pai não produziu texto próprio
    await vi.waitFor(() => expect(got).toHaveLength(1));
    // 2) Resposta real do FILHO entregue com a RAIZ e o agent.
    expect(got[0]).toEqual({
      sessionID: "ses_filho",
      rootSessionID: "ses_pai",
      text: "Plano\ncompleto.",
      agent: "agro/coelhos",
    });
  });

  it("idle: ciclo do FILHO fora da árvore (terceiros) → callback NÃO disparado", async () => {
    const lines = [
      sseLine("session.text.ended", { sessionID: "ses_cli", assistantMessageID: "msg_c", ordinal: 0, text: "resultado de CLI alheia" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_cli" }),
    ];
    const { impl } = makeFetch([
      new Response(sseStream(lines), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    const original = (client as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    (client as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (url, init) => {
      if (url.includes("/api/session/ses_cli")) {
        return sessionResponse({ id: "ses_cli", parentID: "ses_cli_root" });
      }
      return original(url, init);
    };
    const got: unknown[] = [];
    client.onIdleReply(() => got.push("cb"));
    await new Promise((r) => setTimeout(r, 30));
    expect(got).toEqual([]);
  });

  it("idle: sessão própria entrega agent indefinido e rootSessionID = sessionID (contrato)", async () => {
    const client = idleClient([
      sseLine("session.text.ended", { sessionID: "ses_own", assistantMessageID: "msg_o", ordinal: 0, text: "texto próprio" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_own" }),
    ]);
    client.markOwnSession("ses_own");
    const got: Array<{ sessionID: string; rootSessionID: string; agent?: string; text: string }> = [];
    client.onIdleReply((r) => got.push(r));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toEqual({ sessionID: "ses_own", rootSessionID: "ses_own", text: "texto próprio" });
    expect(got[0]?.agent).toBeUndefined();
  });

  it("idle: sessão sem texto acumulado não chama cb", async () => {
    const client = idleClient([
      sseLine("session.execution.succeeded", { sessionID: "ses_muda" }),
    ]);
    client.markOwnSession("ses_muda");
    const got: unknown[] = [];
    client.onIdleReply(() => got.push("cb"));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([]);
  });

  it("idle: após entrega, acumulado da sessão é limpo (2º ciclo sem texto não reentrega)", async () => {
    const client = idleClient([
      sseLine("session.text.ended", { sessionID: "ses_p", assistantMessageID: "msg_a", ordinal: 0, text: "única entrega" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_p" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_p" }),
    ]);
    client.markOwnSession("ses_p");
    const got: string[] = [];
    client.onIdleReply((r) => got.push(r.text));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual(["única entrega"]);
  });
});

// ---- hasActiveDescendants: rastreio de execuções na árvore (A2, bug 2026-12-30) ----

describe("hasActiveDescendants (rastreio de descendentes ativos)", () => {
  /** SSE com os eventos espaçados no tempo (rastreio observa transições). */
  function sseStreamDelayed(lines: string[], stepMs = 15): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        lines.forEach((l, i) => {
          setTimeout(() => controller.enqueue(enc.encode(l + "\n")), (i + 1) * stepMs);
        });
        setTimeout(() => controller.close(), (lines.length + 1) * stepMs);
      },
    });
  }

  /** Cliente com SSE fake + GETs de sessão fake (cadeia via clientFor-like). */
  function trackingClient(
    lines: string[],
    sessions: Array<{ id: string; parentID?: string; agent?: string }> = [],
    opts: { descendantTtlMs?: number } = {},
  ) {
    const { impl } = makeFetch([new Response(sseStreamDelayed(lines), { status: 200 })]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl, opts);
    const original = (client as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    (client as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (url, init) => {
      const m = /\/api\/session\/([^?/]+)$/.exec(url);
      if (m) {
        const found = sessions.find((s) => s.id === decodeURIComponent(m[1]!));
        return found ? sessionResponse(found) : new Response("{}", { status: 404 });
      }
      return original(url, init);
    };
    return client;
  }

  it("started→succeeded da própria sessão: true → false", async () => {
    const client = trackingClient([
      sseLine("session.execution.started", { sessionID: "ses_p" }),
      sseLine("session.execution.succeeded", { sessionID: "ses_p" }),
    ]);
    client.markOwnSession("ses_p");
    client.hasActiveDescendants("ses_p"); // abre o stream
    await vi.waitFor(() => expect(client.hasActiveDescendants("ses_p")).toBe(true), { interval: 5 });
    await vi.waitFor(() => expect(client.hasActiveDescendants("ses_p")).toBe(false));
  });

  it("subagente ativo vinculado à raiz própria: hasActiveDescendants(raiz) === true", async () => {
    const client = trackingClient(
      [sseLine("session.execution.started", { sessionID: "ses_filho" })],
      [{ id: "ses_filho", parentID: "ses_pai", agent: "agro/coelhos" }, { id: "ses_pai", parentID: "ses_root" }],
    );
    client.markOwnSession("ses_root");
    client.hasActiveDescendants("ses_root");
    // Vinculação é async (resolveSessionOrigin): espera resolver.
    await vi.waitFor(() => expect(client.hasActiveDescendants("ses_root")).toBe(true), { interval: 5 });
    // E a raiz da árvore intermediária NÃO conta (só a raiz própria).
    expect(client.hasActiveDescendants("ses_pai")).toBe(false);
  });

  it("descendente de terceiros (fora da árvore) não conta", async () => {
    const client = trackingClient(
      [sseLine("session.execution.started", { sessionID: "ses_cli" })],
      [{ id: "ses_cli", parentID: "ses_cli_root" }, { id: "ses_cli_root" }],
    );
    client.hasActiveDescendants("ses_root");
    await new Promise((r) => setTimeout(r, 30));
    expect(client.hasActiveDescendants("ses_root")).toBe(false);
  });

  it("TTL: registro expira após descendantTtlMs (sem vazamento)", async () => {
    const c2 = trackingClient(
      [sseLine("session.execution.started", { sessionID: "ses_zumbi" })],
      [], // sessão própria: sem resolução de origem — só o TTL a remove
      { descendantTtlMs: 20 },
    );
    c2.markOwnSession("ses_zumbi");
    c2.hasActiveDescendants("ses_zumbi");
    await vi.waitFor(() => expect(c2.hasActiveDescendants("ses_zumbi")).toBe(true), { interval: 5 });
    await new Promise((r) => setTimeout(r, 60));
    expect(c2.hasActiveDescendants("ses_zumbi")).toBe(false);
  });
});

// ---- Ciclo 2: cadeia de sessões (spike S1) — subagentes (task tool) ----

/** sessionInfo fake para GET /api/session/{sid}: {id, parentID?, agent?}. */
function sessionResponse(body: { id: string; parentID?: string; agent?: string }): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("resolveSessionOrigin (cadeia de parentID — spike S1)", () => {
  const ROOT = "ses_root";

  function clientFor(sessions: Array<{ id: string; parentID?: string; agent?: string }>) {
    const { impl } = makeFetch();
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    client.markOwnSession(ROOT);
    const sessionGets: string[] = [];
    const original = (client as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    (client as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (
      url: string,
      init?: RequestInit,
    ) => {
      const m = /\/api\/session\/([^?/]+)/.exec(url);
      if (m) {
        const sid = decodeURIComponent(m[1]!);
        sessionGets.push(sid);
        const found = sessions.find((s) => s.id === sid);
        if (found) return sessionResponse(found);
        return new Response("{}", { status: 404 });
      }
      return original(url, init);
    };
    return { client, sessionGets };
  }

  it("cadeia de 2 níveis (filho → pai → raiz própria) resolve com agent do filho", async () => {
    const { client } = clientFor([
      { id: "ses_filho", parentID: "ses_pai", agent: "agro/coelhos" },
      { id: "ses_pai", parentID: ROOT },
    ]);
    const origin = await client.resolveSessionOrigin("ses_filho");
    expect(origin).toEqual({ rootSessionID: ROOT, agent: "agro/coelhos" });
  });

  it("sessão sem agent reporta origem sem originAgent", async () => {
    const { client } = clientFor([{ id: "ses_filho", parentID: ROOT }]);
    const origin = await client.resolveSessionOrigin("ses_filho");
    expect(origin).toEqual({ rootSessionID: ROOT });
    expect(origin?.agent).toBeUndefined();
  });

  it("cadeia fora da árvore (raiz não-own) → undefined", async () => {
    const { client } = clientFor([
      { id: "ses_cli", parentID: "ses_cli_root" },
      { id: "ses_cli_root" }, // sem parentID, e não é nossa
    ]);
    expect(await client.resolveSessionOrigin("ses_cli")).toBeUndefined();
  });

  it("sessão inexistente (404) → undefined", async () => {
    const { client } = clientFor([]);
    expect(await client.resolveSessionOrigin("ses_fantasma")).toBeUndefined();
  });

  it("cadeia mais funda que 5 níveis → undefined (sem loop infinito)", async () => {
    const chain: Array<{ id: string; parentID: string }> = [];
    for (let i = 0; i < 10; i++) chain.push({ id: `ses_n${i}`, parentID: `ses_n${i + 1}` });
    const { client } = clientFor(chain);
    expect(await client.resolveSessionOrigin("ses_n0")).toBeUndefined();
  });

  it("cache: 2ª chamada do mesmo sessionID não refaz GET", async () => {
    const { client, sessionGets } = clientFor([{ id: "ses_filho", parentID: ROOT, agent: "x" }]);
    await client.resolveSessionOrigin("ses_filho");
    await client.resolveSessionOrigin("ses_filho");
    expect(sessionGets).toEqual(["ses_filho"]);
  });

  it("cache negativo: sessão de terceiros também é cacheada", async () => {
    const { client, sessionGets } = clientFor([{ id: "ses_cli", parentID: "ses_cli_root" }, { id: "ses_cli_root" }]);
    expect(await client.resolveSessionOrigin("ses_cli")).toBeUndefined();
    expect(await client.resolveSessionOrigin("ses_cli")).toBeUndefined();
    expect(sessionGets).toEqual(["ses_cli", "ses_cli_root"]); // filho + raiz, sem repetição da 2ª chamada
  });

  it("GET usa ?directory= quando configurado no cliente", async () => {
    const { impl, calls } = makeFetch();
    const client = new OpencodeHttpClient("http://h", AUTH, impl, { directory: "/tmp/proj" });
    client.markOwnSession(ROOT);
    const original = (client as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    (client as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.includes("/api/session/ses_filho")) {
        expect(url).toContain("directory=%2Ftmp%2Fproj");
        return sessionResponse({ id: "ses_filho", parentID: ROOT });
      }
      return original(url, init);
    };
    const origin = await client.resolveSessionOrigin("ses_filho");
    void calls;
    expect(origin).toEqual({ rootSessionID: ROOT });
  });
});

describe("subscribe com subagente (despacha descendente com originAgent, descarta estranho)", () => {
  it("permission.asked de FILHO (não-own) é despachado quando a cadeia sobe até sessão própria", async () => {
    const event = {
      id: "evt_sub",
      type: "permission.asked",
      data: { id: "per_sub", sessionID: "ses_filho", action: "shell", resources: ["ls"] },
    };
    const { impl } = makeFetch([
      new Response(sseStream([`data: ${JSON.stringify(event)}`]), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    client.markOwnSession("ses_root");
    const original = (client as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    (client as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.includes("/api/session/ses_filho")) {
        return sessionResponse({ id: "ses_filho", parentID: "ses_root", agent: "agro/coelhos" });
      }
      return original(url, init);
    };
    const got: Array<PermissionEvent> = [];
    client.subscribe((ev) => got.push(ev));
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0]).toMatchObject({ permissionID: "per_sub", sessionID: "ses_filho" });
    expect(got[0]?.originAgent).toBe("agro/coelhos");
  });

  it("permission.asked de sessão FORA da árvore continua descartado (regressão)", async () => {
    const event = {
      id: "evt_cli",
      type: "permission.asked",
      data: { id: "per_cli", sessionID: "ses_cli_local", action: "shell", resources: ["rm -rf /"] },
    };
    const { impl } = makeFetch([
      new Response(sseStream([`data: ${JSON.stringify(event)}`]), { status: 200 }),
    ]);
    const client = new OpencodeHttpClient("http://h", AUTH, impl);
    const got: unknown[] = [];
    client.subscribe((ev) => got.push(ev));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([]); // CLI local do usuário: não despacha
  });
});
