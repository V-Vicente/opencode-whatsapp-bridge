// Multi-agente (feat/multiagente-padme): roteamento de agente por chat (M1)
// e fontes única de default/display/marker (src/agents.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AGENT_DISPLAY,
  DEFAULT_AGENT,
  OWNER_AGENT,
  agentDisplay,
  resolveAgentForChat,
  responseMarkerFor,
} from "../src/agents.js";
import { BridgeStore } from "../src/store.js";

describe("constantes de agente (fonte única)", () => {
  it("defaults aprovados", () => {
    expect(DEFAULT_AGENT).toBe("padme");
    expect(OWNER_AGENT).toBe("eduarda");
    expect(AGENT_DISPLAY["padme"]).toBe("Padmé");
    expect(AGENT_DISPLAY["eduarda"]).toBe("Eduarda");
  });
  it("agentDisplay: mapa conhecido e fallback capitalize", () => {
    expect(agentDisplay("padme")).toBe("Padmé");
    expect(agentDisplay("eduarda")).toBe("Eduarda");
    expect(agentDisplay("agrinho")).toBe("Agrinho");
  });
  it("responseMarkerFor deriva do display; fallback capitaliza", () => {
    expect(responseMarkerFor("padme")).toBe("*Padmé :*");
    expect(responseMarkerFor("eduarda")).toBe("*Eduarda :*");
    expect(responseMarkerFor("agrinho")).toBe("*Agrinho :*");
  });
});

describe("BridgeStore.getAgentFor/setAgentFor (chat_agents)", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-store-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("chat sem atribuição → default padme", () => {
    expect(store.getAgentFor("551199@s.whatsapp.net")).toBe(DEFAULT_AGENT);
  });

  it("setAgentFor persiste e pode ser lido por outra instância (restart)", () => {
    store.setAgentFor("551199@s.whatsapp.net", "eduarda");
    store.close();
    const reopened = new BridgeStore(join(dir, "bridge.sqlite3"));
    expect(reopened.getAgentFor("551199@s.whatsapp.net")).toBe("eduarda");
    reopened.close();
  });

  it("upsert: re-atribuição sobrescreve", () => {
    store.setAgentFor("551199@s.whatsapp.net", "eduarda");
    store.setAgentFor("551199@s.whatsapp.net", "padme");
    expect(store.getAgentFor("551199@s.whatsapp.net")).toBe("padme");
  });
});

describe("resolveAgentForChat (self-chat fixo em eduarda)", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "multiagente-resolve-"));
    store = new BridgeStore(join(dir, "bridge.sqlite3"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("owner/self-chat → eduarda SEMPRE (mesmo com assign anterior)", () => {
    store.setAgentFor("3187419385937", "padme"); // tentativa de sobrescrever
    expect(
      resolveAgentForChat("3187419385937@lid", { store, botJids: ["5547933827298", "3187419385937"] }),
    ).toBe(OWNER_AGENT);
  });

  it("chat comum → atribuído ou default; tolera device suffix no botJid", () => {
    expect(resolveAgentForChat("551199@s.whatsapp.net", { store, botJids: ["5547:33@s.whatsapp.net"] })).toBe(DEFAULT_AGENT);
    store.setAgentFor("551199@s.whatsapp.net", "eduarda");
    expect(resolveAgentForChat("551199@s.whatsapp.net", { store, botJids: ["5547933827298"] })).toBe("eduarda");
  });
});
