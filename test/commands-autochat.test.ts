import { describe, expect, it } from "vitest";

import {
  AdminCommands,
  normalizeJidInput,
  type CommandContext,
  type CommandsWaha,
  type ModesStore,
} from "../src/commands.js";
import type { Config } from "../src/config.js";

const fakeConfig = { wahaSession: "bridge" } as unknown as Config;

const OWNER = "5511999999999@s.whatsapp.net";
const ADMIN = "5511888888888@s.whatsapp.net";
const STRANGER = "5511777777777@s.whatsapp.net";

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    chatJid: OWNER,
    senderJid: OWNER,
    isOwner: true,
    isAutoChat: true,
    ...overrides,
  };
}

/** Store de modos fake: registra chamadas p/ provar (não-)execução. */
function makeModesStore(overrides: Partial<ModesStore> = {}): ModesStore & {
  audit: Array<{ actorJid: string; action: string; detail: string }>;
} {
  const audit: Array<{ actorJid: string; action: string; detail: string }> = [];
  const store = {
    mode: "restricted" as const,
    chats: new Map<string, "chat" | "full">(),
    admins: [] as string[],
    audit,
    getMode: () => store.mode,
    setMode: (m: "restricted" | "autonomous") => {
      store.mode = m;
    },
    getChatAccess: (j: string) => store.chats.get(j),
    setChatAccess: (j: string, a: "chat" | "full") => {
      store.chats.set(j, a);
    },
    removeChatAccess: (j: string) => {
      store.chats.delete(j);
    },
    listAuthorizedChats: () =>
      [...store.chats.entries()].map(([chatJid, access]) => ({
        chatJid,
        kind: "individual",
        access,
      })),
    listAdmins: () => [...store.admins],
    addAdmin: (j: string) => {
      if (!store.admins.includes(j)) store.admins.push(j);
    },
    removeAdmin: (j: string) => {
      store.admins = store.admins.filter((a) => a !== j);
    },
    logConfigChange: (actorJid: string, action: string, detail: string) => {
      audit.push({ actorJid, action, detail });
    },
    listConfigAudit: () => [...audit],
    ...overrides,
  };
  return store as ModesStore & { audit: typeof audit };
}

/** Store legado mínimo (findChat por nome usa listChats). */
function makeLegacyStore(chats: Array<{ chatJid: string; kind: string; name?: string }> = []) {
  return {
    listChats: () => chats,
  } as unknown as Parameters<typeof AdminCommands>[0]["store"];
}

function makeCommands(modes: ModesStore, chats: Array<{ chatJid: string; kind: string; name?: string }> = []) {
  const waha: CommandsWaha = { listChats: async () => [] };
  return new AdminCommands({ store: makeLegacyStore(chats), waha, config: fakeConfig, modes });
}

describe("normalizeJidInput (auto-chat usa a mesma normalização)", () => {
  it("número puro vira jid", () => {
    expect(normalizeJidInput("5511888888888")).toBe("5511888888888@s.whatsapp.net");
  });
});

describe("guarda de configuração (/chat *, /mode *)", () => {
  it("não-dono fora do auto-chat SEM admin é bloqueado SEM mutação", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/chat allow 5511888888888",
      makeCtx({ chatJid: STRANGER, senderJid: STRANGER, isOwner: false, isAutoChat: false }),
    );
    expect(res.handled).toBe(true);
    expect(res.reply).toBe("Apenas o dono no auto-chat ou um admin pode configurar conversas.");
    expect(modes.chats.size).toBe(0); // nada executado
    expect(modes.audit).toEqual([]);
    const resMode = await commands.handleCommand(
      "/mode autonomo",
      makeCtx({ chatJid: STRANGER, senderJid: STRANGER, isOwner: false, isAutoChat: false }),
    );
    expect(resMode.reply).toBe("Apenas o dono no auto-chat ou um admin pode configurar conversas.");
    expect(modes.mode).toBe("restricted");
  });

  it("dono FORA do auto-chat recebe aviso educativo SEM executar", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/mode autonomo",
      makeCtx({ chatJid: STRANGER, senderJid: OWNER, isOwner: true, isAutoChat: false }),
    );
    expect(res.reply).toBe("Configuração só no auto-chat (converse com você mesmo) ou seja admin.");
    expect(modes.mode).toBe("restricted"); // nada executado
    expect(modes.audit).toEqual([]);
  });

  it("admin (mesmo não-dono, chat próprio) consegue /chat allow com auditoria do actor real", async () => {
    const modes = makeModesStore();
    modes.addAdmin(ADMIN);
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/chat allow 5511666666666",
      makeCtx({ chatJid: ADMIN, senderJid: ADMIN, isOwner: false, isAutoChat: false }),
    );
    expect(res.reply).toContain("5511666666666@s.whatsapp.net");
    expect(modes.chats.get("5511666666666@s.whatsapp.net")).toBe("chat"); // default conversar
    expect(modes.audit).toEqual([
      { actorJid: ADMIN, action: "chat.allow", detail: "5511666666666@s.whatsapp.net access=chat" },
    ]);
  });

  it("admin casa por user-part COM sufixo de device (:33) do remetente", async () => {
    // Store grava admin sem device (stripDeviceSuffix); o sender do WAHA pode
    // vir "5511888888888:33@s.whatsapp.net" — a guarda casa as duas formas.
    const modes = makeModesStore({ admins: ["5511888888888"] });
    const commands = new AdminCommands({
      store: {} as never,
      waha: { listChats: async () => [] },
      config: fakeConfig,
      modes,
    });
    const res = await commands.handleCommand("/chat allow 5555@s.whatsapp.net conversar", {
      ...makeCtx({ isOwner: false, senderJid: "5511888888888:33@s.whatsapp.net", chatJid: "5511888888888@s.whatsapp.net" }),
    });
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("Conversa autorizada");
    expect(modes.chats.get("5555@s.whatsapp.net")).toBe("chat");
  });

  it("admin casa por user-part (jid com @lid)", async () => {
    const modes = makeModesStore();
    modes.addAdmin("5511888888888@lid");
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/mode",
      makeCtx({ chatJid: "5511888888888@lid", senderJid: "5511888888888@lid", isOwner: false, isAutoChat: false }),
    );
    expect(res.handled).toBe(true);
    expect(res.reply).toContain("restrito");
  });
});

describe("/chat", () => {
  it("allow com nível completo grava access=full e audita", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand("/chat allow 5511666666666 completo", makeCtx());
    expect(res.reply).toContain("5511666666666@s.whatsapp.net");
    expect(modes.chats.get("5511666666666@s.whatsapp.net")).toBe("full");
    expect(modes.audit).toEqual([
      { actorJid: OWNER, action: "chat.allow", detail: "5511666666666@s.whatsapp.net access=full" },
    ]);
  });

  it("allow aceita nível 'conversar' explícito e rejeita nível inválido", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    expect((await commands.handleCommand("/chat allow 5511666666666 conversar", makeCtx())).reply).toContain(
      "5511666666666",
    );
    expect(modes.chats.get("5511666666666@s.whatsapp.net")).toBe("chat");
    const bad = await commands.handleCommand("/chat allow 5511555555555 bananeira", makeCtx());
    expect(bad.reply).toContain("Uso:");
    expect(modes.chats.has("5511555555555@s.whatsapp.net")).toBe(false);
  });

  it("allow por NOME de chat registrado (findChat)", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes, [
      { chatJid: "5511555555555@s.whatsapp.net", kind: "individual", name: "Maria" },
    ]);
    const res = await commands.handleCommand("/chat allow Maria", makeCtx());
    expect(res.reply).toContain("5511555555555@s.whatsapp.net");
    expect(modes.chats.get("5511555555555@s.whatsapp.net")).toBe("chat");
  });

  it("deny remove o acesso e audita", async () => {
    const modes = makeModesStore();
    modes.setChatAccess("5511666666666@s.whatsapp.net", "chat");
    const commands = makeCommands(modes);
    const res = await commands.handleCommand("/chat deny 5511666666666", makeCtx());
    expect(res.reply).toContain("5511666666666@s.whatsapp.net");
    expect(modes.chats.has("5511666666666@s.whatsapp.net")).toBe(false);
    expect(modes.audit).toEqual([
      { actorJid: OWNER, action: "chat.deny", detail: "5511666666666@s.whatsapp.net" },
    ]);
    const missing = await commands.handleCommand("/chat deny 5511000000000", makeCtx());
    expect(missing.reply).toContain("não encontrado");
  });

  it("status renderiza modo global + conversas com nível", async () => {
    const modes = makeModesStore();
    modes.setMode("autonomous");
    modes.setChatAccess("5511666666666@s.whatsapp.net", "chat");
    modes.setChatAccess("5511555555555@s.whatsapp.net", "full");
    const commands = makeCommands(modes);
    const res = await commands.handleCommand("/chat status", makeCtx());
    expect(res.reply).toContain("autônomo");
    expect(res.reply).toContain("5511666666666@s.whatsapp.net");
    expect(res.reply).toContain("conversar");
    expect(res.reply).toContain("conversar + executar");
    // /chat list mostra a mesma lista
    const list = await commands.handleCommand("/chat list", makeCtx());
    expect(list.reply).toContain("5511555555555@s.whatsapp.net");
  });

  it("argumento ausente responde uso, sem mutação", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand("/chat allow", makeCtx());
    expect(res.reply).toContain("Uso:");
    expect(modes.audit).toEqual([]);
  });
});

describe("/mode", () => {
  it("grava modo autônomo com auditoria", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand("/mode autonomo", makeCtx());
    expect(res.reply).toContain("autônomo");
    expect(modes.mode).toBe("autonomous");
    expect(modes.audit).toEqual([{ actorJid: OWNER, action: "mode.change", detail: "autonomous" }]);
  });

  it("grava modo restrito", async () => {
    const modes = makeModesStore();
    modes.setMode("autonomous");
    const commands = makeCommands(modes);
    await commands.handleCommand("/mode restrito", makeCtx());
    expect(modes.mode).toBe("restricted");
    expect(modes.audit[0]?.action).toBe("mode.change");
  });

  it("sem args mostra o modo atual; inválido responde uso", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    expect((await commands.handleCommand("/mode", makeCtx())).reply).toContain("restrito");
    expect((await commands.handleCommand("/mode livres", makeCtx())).reply).toContain("Uso:");
    expect(modes.audit).toEqual([]);
  });
});

describe("/admin (SÓ dono no auto-chat)", () => {
  it("não-dono é bloqueado SEM executar", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/admin allow 5511666666666",
      makeCtx({ senderJid: STRANGER, isOwner: false }),
    );
    expect(res.reply).toBe("Apenas o dono no auto-chat gerencia admins.");
    expect(modes.admins).toEqual([]);
    expect(modes.audit).toEqual([]);
  });

  it("dono no auto-chat adiciona/remove admins com auditoria; fora do auto-chat é bloqueado", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    await commands.handleCommand("/admin allow 5511666666666", makeCtx());
    expect(modes.admins).toContain("5511666666666@s.whatsapp.net");
    expect(modes.audit).toEqual([
      { actorJid: OWNER, action: "admin.allow", detail: "5511666666666@s.whatsapp.net" },
    ]);
    await commands.handleCommand("/admin deny 5511666666666", makeCtx());
    expect(modes.admins).not.toContain("5511666666666@s.whatsapp.net");
    expect(modes.audit[1]).toEqual({ actorJid: OWNER, action: "admin.deny", detail: "5511666666666@s.whatsapp.net" });
    const fora = await commands.handleCommand(
      "/admin allow 5511666666666",
      makeCtx({ chatJid: STRANGER, senderJid: OWNER, isAutoChat: false }),
    );
    expect(fora.reply).toBe("Apenas o dono no auto-chat gerencia admins.");
    const list = await commands.handleCommand("/admin list", makeCtx());
    expect(list.reply).toContain("Nenhum admin");
  });

  it("dono fora do auto-chat MAS admin consegue /chat allow (exceção do contrato)", async () => {
    const modes = makeModesStore();
    modes.addAdmin(OWNER);
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/chat allow 5511666666666",
      makeCtx({ chatJid: OWNER, senderJid: OWNER, isOwner: true, isAutoChat: false }),
    );
    expect(res.reply).toContain("5511666666666@s.whatsapp.net");
    expect(modes.chats.size).toBe(1);
  });
});

describe("comandos legados mantêm guarda atual (isOwner)", () => {
  it("não-dono continua bloqueado em /owners", async () => {
    const modes = makeModesStore();
    const commands = makeCommands(modes);
    const res = await commands.handleCommand(
      "/owners",
      makeCtx({ chatJid: STRANGER, senderJid: STRANGER, isOwner: false, isAutoChat: false }),
    );
    expect(res.reply).toBe("Apenas o dono pode usar comandos.");
  });
});

// fix/chat-silencioso-owner-lid: /chat a seco responde com STATUS + dica de
// uso (antes devolvia só usage cru; o silêncio real era o descarte a montante
// no bridge — regressão do bridge em test/owner-lid.test.ts).
describe("/chat sem subcomando", () => {
  it("responde com o mesmo output de /chat status + dica de uso", async () => {
    const modes = makeModesStore();
    modes.setChatAccess("5511999999999@s.whatsapp.net", "chat");
    const commands = makeCommands(modes);
    const res = await commands.handleCommand("/chat", makeCtx());
    expect(res.reply).toContain("Modo:");
    expect(res.reply).toContain("Dica: /chat allow <número|nome> [conversar|completo] | /chat deny <número|nome>");
    // Mesmo output de /chat status, mais a dica.
    const status = await commands.handleCommand("/chat status", makeCtx());
    expect(res.reply).toContain(status.reply!);
  });
});
