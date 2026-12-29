// Matriz de roteamento (B3, feat/auto-chat-modes) — contratos em
// docs/plans/contracts-auto-chat.md, seção Router.
//
// Ordem dos checks: auto-chat → broadcast/status → grupos → resto por modo.
// Casamento de registro é EXATO por chatJid completo (@lid NÃO casa com
// @s.whatsapp.net de mesma user-part — decisão documentada em teste).
import { describe, expect, it } from "vitest";

import { routeDecision } from "../src/router.js";

type FakeDeps = {
  mode: "restricted" | "autonomous";
  access?: Record<string, "chat" | "full">;
};

function deps({ mode, access = {} }: FakeDeps) {
  return {
    mode,
    chatAccess: (chatJid: string) => access[chatJid],
    isSelfChat: (chatJid: string) =>
      chatJid.split("@")[0] === "559900000000",
  };
}

describe("routeDecision — auto-chat", () => {
  it("self-chat em modo restrito → admin", () => {
    expect(routeDecision({ chatJid: "559900000000@s.whatsapp.net" }, deps({ mode: "restricted" })))
      .toEqual({ action: "admin" });
  });

  it("self-chat (variante @lid) em modo autônomo → admin", () => {
    expect(routeDecision({ chatJid: "559900000000@lid" }, deps({ mode: "autonomous" })))
      .toEqual({ action: "admin" });
  });

  it("self-chat (variante @lid) em modo restrito também → admin (auto-chat casa por user-part)", () => {
    // Spike B0: self-chat chega tanto como @c.us quanto @lid com o MESMO
    // user-part — isSelfChat (config.ts) casa por user-part nos dois modos.
    expect(routeDecision({ chatJid: "559900000000@lid" }, deps({ mode: "restricted" })))
      .toEqual({ action: "admin" });
  });

  it("auto-chat vence broadcast: chatJid do bot nunca cai em ignore", () => {
    // se isSelfChat casar, admin mesmo se o jid pareça broadcast (ordem dos checks)
    expect(routeDecision({ chatJid: "559900000000@broadcast" }, deps({ mode: "autonomous" })))
      .toEqual({ action: "admin" });
  });
});

describe("routeDecision — broadcast/status/newsletter", () => {
  it("status@broadcast em ambos os modos → ignore broadcast/status", () => {
    for (const mode of ["restricted", "autonomous"] as const) {
      expect(routeDecision({ chatJid: "status@broadcast" }, deps({ mode })))
        .toEqual({ action: "ignore", reason: "broadcast/status" });
    }
  });

  it("@broadcast genérico em ambos os modos → ignore broadcast/status", () => {
    for (const mode of ["restricted", "autonomous"] as const) {
      expect(routeDecision({ chatJid: "12345@broadcast" }, deps({ mode })))
        .toEqual({ action: "ignore", reason: "broadcast/status" });
    }
  });

  it("@newsletter em ambos os modos → ignore broadcast/status", () => {
    for (const mode of ["restricted", "autonomous"] as const) {
      expect(routeDecision({ chatJid: "12345@newsletter" }, deps({ mode })))
        .toEqual({ action: "ignore", reason: "broadcast/status" });
    }
  });
});

describe("routeDecision — @meta.ai (spike B0)", () => {
  it("@meta.ai em ambos os modos → ignore broadcast/status", () => {
    for (const mode of ["restricted", "autonomous"] as const) {
      expect(routeDecision({ chatJid: "5511999@s.whatsapp.net@meta.ai" }, deps({ mode })))
        .toEqual({ action: "ignore", reason: "broadcast/status" });
    }
  });
});

describe("routeDecision — grupos (@g.us)", () => {
  const group = "120363@g.us";

  it("grupo registrado access=full no restrito → prompt full", () => {
    expect(routeDecision({ chatJid: group }, deps({ mode: "restricted", access: { [group]: "full" } })))
      .toEqual({ action: "prompt", access: "full" });
  });

  it("grupo registrado access=chat no autônomo → access do registro (chat)", () => {
    expect(routeDecision({ chatJid: group }, deps({ mode: "autonomous", access: { [group]: "chat" } })))
      .toEqual({ action: "prompt", access: "chat" });
  });

  it("grupo registrado access=full no autônomo → access do registro (full)", () => {
    expect(routeDecision({ chatJid: group }, deps({ mode: "autonomous", access: { [group]: "full" } })))
      .toEqual({ action: "prompt", access: "full" });
  });

  it("grupo NÃO registrado no autônomo → ignore (NÃO vira prompt; decisão do dono)", () => {
    expect(routeDecision({ chatJid: group }, deps({ mode: "autonomous" })))
      .toEqual({ action: "ignore", reason: "nao-autorizada" });
  });

  it("grupo NÃO registrado no restrito → ignore nao-autorizada", () => {
    expect(routeDecision({ chatJid: group }, deps({ mode: "restricted" })))
      .toEqual({ action: "ignore", reason: "nao-autorizada" });
  });
});

describe("routeDecision — individual", () => {
  const jid = "5511999@s.whatsapp.net";

  it("individual não registrado no restrito → ignore nao-autorizada", () => {
    expect(routeDecision({ chatJid: jid }, deps({ mode: "restricted" })))
      .toEqual({ action: "ignore", reason: "nao-autorizada" });
  });

  it("individual não registrado no autônomo → prompt access chat (default, decisão do dono)", () => {
    expect(routeDecision({ chatJid: jid }, deps({ mode: "autonomous" })))
      .toEqual({ action: "prompt", access: "chat" });
  });

  it("individual registrado access=full no autônomo → prompt full", () => {
    expect(routeDecision({ chatJid: jid }, deps({ mode: "autonomous", access: { [jid]: "full" } })))
      .toEqual({ action: "prompt", access: "full" });
  });

  it("individual registrado access=chat no restrito → prompt chat", () => {
    expect(routeDecision({ chatJid: jid }, deps({ mode: "restricted", access: { [jid]: "chat" } })))
      .toEqual({ action: "prompt", access: "chat" });
  });
});

describe("routeDecision — @lid (casamento de registro EXATO por chatJid completo)", () => {
  it("@lid não registrado NÃO casa com registro @s.whatsapp.net de mesma user-part (autônomo)", () => {
    const access = { "5511999@s.whatsapp.net": "full" as const };
    expect(routeDecision({ chatJid: "5511999@lid" }, deps({ mode: "autonomous", access })))
      .toEqual({ action: "prompt", access: "chat" }); // default de autônomo, NÃO o full do registro PN
  });

  it("@lid não registrado no restrito → ignore (mesma user-part PN não autoriza)", () => {
    const access = { "5511999@s.whatsapp.net": "full" as const };
    expect(routeDecision({ chatJid: "5511999@lid" }, deps({ mode: "restricted", access })))
      .toEqual({ action: "ignore", reason: "nao-autorizada" });
  });

  it("@lid registrado EXATAMENTE → access do registro", () => {
    const access = { "5511999@lid": "full" as const };
    expect(routeDecision({ chatJid: "5511999@lid" }, deps({ mode: "restricted", access })))
      .toEqual({ action: "prompt", access: "full" });
  });
});
