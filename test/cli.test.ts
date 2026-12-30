// B4 — CLI espelho de modos e chats (feat/auto-chat-modes).
// Helpers PUROS testados com store real em tmp; o wiring do commander é
// wrapper fino (withStore) sem lógica própria.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatChats, formatMode, normalizeModeArg, setModeFromArg } from "../src/cli.js";
import { BridgeStore } from "../src/store.js";

describe("CLI modos/chats (espelho do store)", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wa-bridge-cli-"));
    store = new BridgeStore(join(dir, "b.sqlite3"));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("normalizeModeArg", () => {
    it("aceita autonomo/restrito (pt, sem acento) e valores canônicos", () => {
      expect(normalizeModeArg("autonomo")).toBe("autonomous");
      expect(normalizeModeArg("restrito")).toBe("restricted");
      expect(normalizeModeArg("autonomous")).toBe("autonomous");
      expect(normalizeModeArg("restricted")).toBe("restricted");
    });
    it("rejeita inválido/vazio → null", () => {
      expect(normalizeModeArg("")).toBeNull();
      expect(normalizeModeArg("livre")).toBeNull();
    });
  });

  describe("formatMode", () => {
    it("mostra o modo atual em pt", () => {
      expect(formatMode(store)).toBe("Modo: restrito"); // default
      store.setMode("autonomous");
      expect(formatMode(store)).toBe("Modo: autônomo");
    });
  });

  describe("setModeFromArg", () => {
    it("seta e persiste; confirma em pt", () => {
      expect(setModeFromArg(store, "autonomo")).toBe("Modo alterado: autônomo");
      const reopened = new BridgeStore(join(dir, "b.sqlite3"));
      expect(reopened.getMode()).toBe("autonomous");
      reopened.close();
    });
    it("inválido → uso, sem mutação", () => {
      expect(setModeFromArg(store, "xyz")).toContain("Uso:");
      expect(store.getMode()).toBe("restricted");
    });
  });

  describe("formatChats", () => {
    it("vazio → mensagem clara", () => {
      expect(formatChats(store)).toContain("Nenhuma conversa autorizada");
    });
    it("lista chats com nível + admins", () => {
      store.addChat("5555@s.whatsapp.net", "Alguém"); // S6 → chat (conversar)
      store.setChatAccess("6666@s.whatsapp.net", "full"); // promoção → full
      store.addAdmin("777@lid");
      const out = formatChats(store);
      expect(out).toContain("5555@s.whatsapp.net (Alguém) — conversar\n");
      expect(out).toContain("6666@s.whatsapp.net — conversar + executar");
      expect(out).toContain("Admins:");
      expect(out).toContain("777");
    });
    it("sem admins → linha 'nenhum'", () => {
      expect(formatChats(store)).toContain("Nenhum admin registrado");
    });
  });
});
