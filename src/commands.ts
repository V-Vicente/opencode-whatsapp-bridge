// Router de comandos de administração (ciclo 2, docs/plans/ciclo2.md B2).
//
// Contrato com o bridge: `handleCommand(text, ctx) → {handled, reply?}`.
// O ROUTER NÃO decide quem é dono — recebe `isOwner` no ctx e, se falso,
// responde com bloqueio SEM executar nada (segurança). A decisão de QUAIS
// chats aceitam comandos é do bridge (self-chat + grupo "IA"), não daqui.
//
// Normalização de JID: entrada com @ é gravada como veio (não inventamos
// domínio); número puro de owner/chat vira `<num>@s.whatsapp.net`.
import type { BridgeStore } from "./store.js";
import type { Config } from "./config.js";
// Tipos compartilhados: types.ts é a FONTE (contrato contracts-auto-chat.md —
// divergência dos tipos locais do Dev B consolidada na integração).
import type { BotMode, ChatAccess } from "./types.js";

export type CommandContext = {
  chatJid: string;
  senderJid: string;
  isOwner: boolean;
  /** true quando chatJid === self-chat (BOT_JID). Ausente/false = fora do auto-chat. */
  isAutoChat?: boolean;
};

/**
 * Tipo LOCAL de injeção: só os métodos de store que os comandos do auto-chat
 * usam (a BridgeStore completa do Dev A ainda não existe nesta branch; em
 * integração o store real satisfaz esta interface). NÃO redefinimos types.ts.
 */
export type ModesStore = {
  getMode(): BotMode;
  setMode(mode: BotMode): void;
  getChatAccess(chatJid: string): ChatAccess | undefined;
  setChatAccess(chatJid: string, access: ChatAccess): void;
  /** Negar conversa: precisa remover (setChatAccess é só upsert). */
  removeChatAccess(chatJid: string): void;
  listAuthorizedChats(): Array<{ chatJid: string; kind: string; name?: string; access: ChatAccess }>;
  listAdmins(): string[];
  addAdmin(jid: string): void;
  removeAdmin(jid: string): void;
  logConfigChange(actorJid: string, action: string, detail: string): void;
  listConfigAudit(limit?: number): Array<{ ts: number; actorJid: string; action: string; detail: string }>;
};

export type CommandResult = { handled: boolean; reply?: string };

/** Interface local do WAHA injetada (testes usam fake — nunca WahaClient real). */
export type CommandsWaha = {
  listChats(): Promise<Array<{ jid: string; name: string }>>;
};

export type AdminCommandsDeps = {
  store: BridgeStore;
  waha: CommandsWaha;
  config: Config;
  /**
   * /reload: recarrega a sessão do chat (injetada pelo bridge — roda NA
   * FILA de prompts). Opcional: build sem wiring responde erro claro em vez
   * de quebrar.
   */
  reloadSession?: (chatJid: string) => Promise<string>;
  /**
   * Store dos modos do auto-chat (injetado; testes usam fake). Default: o
   * BridgeStore em `store` (que, pós-integração do Dev A, implementa ModesStore).
   */
  modes?: ModesStore;
};

const DENIED_REPLY = "Apenas o dono pode usar comandos.";
const CONFIG_DENIED_REPLY = "Apenas o dono no auto-chat ou um admin pode configurar conversas.";
const OWNER_OUTSIDE_AUTOCHAT_REPLY =
  "Configuração só no auto-chat (converse com você mesmo) ou seja admin.";
const ADMIN_DENIED_REPLY = "Apenas o dono no auto-chat gerencia admins.";
const ACCESS_LABEL: Record<ChatAccess, string> = {
  chat: "conversar",
  full: "conversar + executar",
};
const MODE_LABEL: Record<BotMode, string> = {
  restricted: "restrito",
  autonomous: "autônomo",
};

/**
 * Normaliza JID informado pelo dono: com "@" volta como veio (inclui @lid e
 * @g.us); número puro (só dígitos) vira `<num>@s.whatsapp.net`. Qualquer
 * outra coisa (nome, vazio) volta null — quem lida com nome é o chamador.
 */
export function normalizeJidInput(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  // tolera espaço interno digitado por engano ("5511 @s.whatsapp.net")
  if (value.includes("@")) return value.replace(/\s+/g, "");
  if (/^\d+$/.test(value)) return `${value}@s.whatsapp.net`;
  return null;
}

/** Parte do usuário de um JID ("5511@s.whatsapp.net" → "5511"). */
function userPart(jid: string): string {
  return jid.split("@")[0] ?? jid;
}

/**
 * Remove sufixo de device ("5511:33@s.whatsapp.net" → "5511@s.whatsapp.net"),
 * como o store (BridgeStore.addAdmin) faz ao gravar admins — a comparação da
 * guarda PRECISA casar as duas formas (admins casados por user-part, D5).
 */
function stripDeviceSuffix(jid: string): string {
  return jid.replace(/:\d+(?=@)/, "");
}

/** userPart sem sufixo de device — comparação canônica da guarda de admins. */
function adminKey(jid: string): string {
  return userPart(stripDeviceSuffix(jid));
}

const HELP = [
  "Comandos do dono:",
  "/owners — lista donos",
  "/add-owner <jid|número>",
  "/remove-owner <jid|número>",
  "/chats — chats registrados",
  "/add-chat <número> [nome]",
  "/remove-chat <número|nome>",
  "/groups — grupos do WhatsApp",
  "/add-group <nome>",
  "/remove-group <nome>",
  "/status — status geral",
  "/permissions — regras SEMPRE",
  "/revoke [padrão]",
  "/reload — recarrega a sessão do chat (contexto novo)",
  "/chat status — modo do bot + conversas autorizadas",
  "/chat allow <número|nome> [conversar|completo]",
  "/chat deny <número|nome>",
  "/mode [autonomo|restrito] — modo global do bot",
  "/admin allow|deny <número> — admins (só dono no auto-chat)",
  "/help",
].join("\n");

export class AdminCommands {
  private readonly modesStore: ModesStore;

  constructor(private readonly deps: AdminCommandsDeps) {
    // Fallback: BridgeStore real (pós Dev A) satisfaz ModesStore por estrutura.
    this.modesStore = deps.modes ?? (deps.store as unknown as ModesStore);
  }

  async handleCommand(text: string, ctx: CommandContext): Promise<CommandResult> {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) return { handled: false };

    const [cmd, ...args] = trimmed.slice(1).split(/\s+/);

    // ---- /admin: EXIGE dono no auto-chat (antes de qualquer outra guarda) ----
    if (cmd === "admin") {
      if (!(ctx.isOwner && ctx.isAutoChat)) {
        return { handled: true, reply: ADMIN_DENIED_REPLY };
      }
      return { handled: true, reply: this.handleAdmin(args, ctx.senderJid) };
    }

    // ---- Guarda NOVA de configuração (/chat *, /mode *): aceita dono no
    // auto-chat OU admin (casado por user-part); dono fora do auto-chat recebe
    // aviso educativo; demais são bloqueados SEM executar nada. ----
    if (cmd === "chat" || cmd === "mode") {
      const senderUser = adminKey(ctx.senderJid);
      const isAdmin = this.modesStore.listAdmins().some((a) => adminKey(a) === senderUser);
      if (!isAdmin) {
        if (ctx.isOwner && ctx.isAutoChat) {
          // ok: dono no console
        } else if (ctx.isOwner) {
          return { handled: true, reply: OWNER_OUTSIDE_AUTOCHAT_REPLY };
        } else {
          return { handled: true, reply: CONFIG_DENIED_REPLY };
        }
      }
      return cmd === "chat"
        ? { handled: true, reply: this.handleChat(args, ctx.senderJid) }
        : { handled: true, reply: this.handleMode(args, ctx.senderJid) };
    }

    // Guarda de segurança ANTES de qualquer execução: não-dono não toca no estado.
    if (!ctx.isOwner) return { handled: true, reply: DENIED_REPLY };

    switch (cmd) {
      case "help":
        return { handled: true, reply: HELP };
      case "owners":
        return { handled: true, reply: this.replyOwners() };
      case "add-owner":
        return { handled: true, reply: this.addOwner(args[0] ?? "") };
      case "remove-owner":
        return { handled: true, reply: this.removeOwner(args[0] ?? "") };
      case "chats":
        return { handled: true, reply: this.replyChats() };
      case "add-chat": {
        const name = args.slice(1).join(" ").trim() || undefined;
        return { handled: true, reply: this.addChat(args[0] ?? "", name) };
      }
      case "remove-chat":
        return { handled: true, reply: this.removeChat(args.join(" ")) };
      case "groups":
        return { handled: true, reply: await this.replyGroups() };
      case "add-group":
        return { handled: true, reply: await this.addGroup(args.join(" ")) };
      case "remove-group":
        return { handled: true, reply: this.removeGroup(args.join(" ")) };
      case "status":
        return { handled: true, reply: await this.replyStatus() };
      case "permissions":
        return { handled: true, reply: this.replyPermissions() };
      case "reload": {
        // Argumento extra é aceito e IGNORADO (sem semântica inventada).
        return { handled: true, reply: await this.reload(ctx.chatJid) };
      }
      case "revoke": {
        const pattern = args.join(" ").trim();
        return { handled: true, reply: this.revoke(pattern) };
      }
      default:
        return { handled: true, reply: "Comando desconhecido. Use /help." };
    }
  }

  // ---- auto-chat: /chat ----

  /** Resolve <número|nome> → chatJid: normaliza número/JID; senão procura por nome. */
  private resolveChatTarget(query: string): string | null {
    const q = query.trim();
    if (!q) return null;
    return normalizeJidInput(q) ?? this.findChat(q)?.chatJid ?? null;
  }

  private handleChat(args: string[], actor: string): string {
    const sub = args[0] ?? "";
    if (sub === "status" || sub === "list") {
      const mode = MODE_LABEL[this.modesStore.getMode()];
      const chats = this.modesStore.listAuthorizedChats();
      if (sub === "list") {
        if (!chats.length) return "Nenhuma conversa autorizada.";
        return `Conversas autorizadas:\n${chats
          .map((c) => `- ${c.chatJid}${c.name ? ` (${c.name})` : ""} — ${ACCESS_LABEL[c.access]}`)
          .join("\n")}`;
      }
      const lines = [`Modo: ${mode}`];
      lines.push(
        chats.length
          ? `Conversas autorizadas:\n${chats
              .map((c) => `- ${c.chatJid}${c.name ? ` (${c.name})` : ""} — ${ACCESS_LABEL[c.access]}`)
              .join("\n")}`
          : "Nenhuma conversa autorizada.",
      );
      return lines.join("\n");
    }
    if (sub === "allow") {
      const target = args[1] ?? "";
      const levelRaw = (args[2] ?? "conversar").toLowerCase();
      const access: ChatAccess | null =
        levelRaw === "conversar" ? "chat" : levelRaw === "completo" ? "full" : null;
      const jid = this.resolveChatTarget(target);
      if (!jid || !access) return "Uso: /chat allow <número|nome> [conversar|completo]";
      this.modesStore.setChatAccess(jid, access);
      this.modesStore.logConfigChange(actor, "chat.allow", `${jid} access=${access}`);
      return `Conversa autorizada: ${jid} (${ACCESS_LABEL[access]})`;
    }
    if (sub === "deny") {
      const jid = this.resolveChatTarget(args[1] ?? "");
      if (!jid) return "Uso: /chat deny <número|nome>";
      const current = this.modesStore.getChatAccess(jid);
      if (current === undefined) return "Chat não encontrado.";
      this.modesStore.removeChatAccess(jid);
      this.modesStore.logConfigChange(actor, "chat.deny", jid);
      return `Conversa removida: ${jid}`;
    }
    return "Uso: /chat status | /chat allow <número|nome> [conversar|completo] | /chat deny <número|nome>";
  }

  // ---- auto-chat: /mode ----

  private handleMode(args: string[], actor: string): string {
    const raw = (args[0] ?? "").toLowerCase();
    if (!raw) return `Modo atual: ${MODE_LABEL[this.modesStore.getMode()]}`;
    const mode: BotMode | null = raw === "autonomo" ? "autonomous" : raw === "restrito" ? "restricted" : null;
    if (!mode) return "Uso: /mode [autonomo|restrito]";
    this.modesStore.setMode(mode);
    this.modesStore.logConfigChange(actor, "mode.change", mode);
    return `Modo alterado: ${MODE_LABEL[mode]}`;
  }

  // ---- auto-chat: /admin (só dono no auto-chat, garantido no dispatch) ----

  private handleAdmin(args: string[], actor: string): string {
    const sub = args[0] ?? "";
    if (sub === "list") {
      const admins = this.modesStore.listAdmins();
      return admins.length ? `Admins:\n${admins.join("\n")}` : "Nenhum admin registrado.";
    }
    if (sub === "allow" || sub === "deny") {
      const jid = normalizeJidInput(args[1] ?? "");
      if (!jid) return `Uso: /admin ${sub} <número>`;
      if (sub === "allow") {
        this.modesStore.addAdmin(jid);
        this.modesStore.logConfigChange(actor, "admin.allow", jid);
        return `Admin adicionado: ${jid}`;
      }
      const admins = this.modesStore.listAdmins();
      if (!admins.some((a) => adminKey(a) === adminKey(jid))) return "Esse admin não existe.";
      this.modesStore.removeAdmin(admins.find((a) => adminKey(a) === adminKey(jid)) ?? jid);
      this.modesStore.logConfigChange(actor, "admin.deny", jid);
      return `Admin removido: ${jid}`;
    }
    return "Uso: /admin allow <número> | /admin deny <número> | /admin list";
  }

  // ---- reload ----

  private async reload(chatJid: string): Promise<string> {
    const reloadSession = this.deps.reloadSession;
    if (reloadSession === undefined) {
      return "Reload indisponível nesta build — atualize o bridge.";
    }
    try {
      return await reloadSession(chatJid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Erro ao recarregar sessão: ${msg}`;
    }
  }

  // ---- owners ----

  private replyOwners(): string {
    const owners = this.deps.store.listOwners();
    return owners.length ? `Donos:\n${owners.join("\n")}` : "Nenhum dono registrado.";
  }

  private addOwner(raw: string): string {
    const jid = normalizeJidInput(raw);
    if (!jid) return "Uso: /add-owner <jid|número>";
    if (this.deps.store.listOwners().includes(jid)) return "Esse dono já está registrado.";
    this.deps.store.addOwner(jid);
    return `Dono adicionado: ${jid}`;
  }

  private removeOwner(raw: string): string {
    const jid = normalizeJidInput(raw);
    if (!jid) return "Uso: /remove-owner <jid|número>";
    const owners = this.deps.store.listOwners();
    if (!owners.includes(jid)) return "Esse dono não existe.";
    // Guarda: nunca deixar a lista sem dono (ninguém poderia mais comandar).
    if (owners.length <= 1) return "Não é possível remover o último dono.";
    this.deps.store.removeOwner(jid);
    return `Dono removido: ${jid}`;
  }

  // ---- chats ----

  private replyChats(): string {
    const chats = this.deps.store.listChats();
    if (!chats.length) return "Nenhum chat registrado.";
    return `Chats registrados:\n${chats
      .map((c) => `- ${c.chatJid}${c.name ? ` (${c.name})` : ""} [${c.kind}]`)
      .join("\n")}`;
  }

  private addChat(raw: string, name?: string): string {
    const jid = normalizeJidInput(raw);
    if (!jid) return "Uso: /add-chat <número> [nome]";
    if (this.deps.store.listChats().some((c) => c.chatJid === jid)) {
      return "Esse chat já está registrado.";
    }
    this.deps.store.addChat(jid, name);
    return `Chat registrado: ${jid}${name ? ` (${name})` : ""}`;
  }

  /** Casa número (user part) OU nome (case-insensitive, exato). */
  private findChat(query: string): { chatJid: string; kind: string; name?: string } | null {
    const q = query.trim();
    if (!q) return null;
    const chats = this.deps.store.listChats();
    const byJid = chats.find((c) => c.chatJid === q || userPart(c.chatJid) === userPart(q));
    if (byJid) return byJid;
    const lower = q.toLowerCase();
    return chats.find((c) => (c.name ?? "").toLowerCase() === lower) ?? null;
  }

  private removeChat(query: string): string {
    const chat = this.findChat(query);
    if (!chat) return "Chat não encontrado.";
    if (chat.kind === "group") return "Use /remove-group para grupos.";
    this.deps.store.removeChat(chat.chatJid);
    return `Chat removido: ${chat.chatJid}`;
  }

  // ---- grupos (via WAHA) ----

  private async wahaGroups(): Promise<Array<{ jid: string; name: string }>> {
    const chats = await this.deps.waha.listChats();
    return chats.filter((c) => c.jid.endsWith("@g.us"));
  }

  private async replyGroups(): Promise<string> {
    let groups: Array<{ jid: string; name: string }>;
    try {
      groups = await this.wahaGroups();
    } catch (err) {
      return `Erro ao consultar o WAHA: ${err instanceof Error ? err.message : String(err)}`;
    }
    return groups.length ? `Grupos:\n${groups.map((g) => `- ${g.name} (${g.jid})`).join("\n")}` : "Nenhum grupo.";
  }

  private async addGroup(rawName: string): Promise<string> {
    const name = rawName.trim();
    if (!name) return "Uso: /add-group <nome>";
    let groups: Array<{ jid: string; name: string }>;
    try {
      groups = await this.wahaGroups();
    } catch (err) {
      return `Erro ao consultar o WAHA: ${err instanceof Error ? err.message : String(err)}`;
    }
    const exact = groups.find((g) => g.name === name);
    const lower = name.toLowerCase();
    const chat = exact ?? groups.find((g) => g.name.toLowerCase().includes(lower));
    if (!chat) return `Grupo '${name}' não encontrado no WhatsApp. Use /groups para listar.`;
    if (this.deps.store.listChats().some((c) => c.chatJid === chat.jid)) {
      return "Esse grupo já está registrado.";
    }
    this.deps.store.addGroup(chat.jid, chat.name);
    return `Grupo registrado: ${chat.name} (${chat.jid})`;
  }

  private removeGroup(rawName: string): string {
    const name = rawName.trim();
    if (!name) return "Uso: /remove-group <nome>";
    const chat = this.findChat(name);
    if (!chat || chat.kind !== "group") return "Grupo não registrado.";
    this.deps.store.removeChat(chat.chatJid);
    return `Grupo removido: ${chat.chatJid}`;
  }

  // ---- status / permissões ----

  private async replyStatus(): Promise<string> {
    let groups = 0;
    let wahaOk = true;
    try {
      groups = (await this.wahaGroups()).length;
    } catch {
      wahaOk = false;
    }
    const chats = this.deps.store.listChats();
    const sessions = this.deps.store.listSessions();
    const lines = [
      `WAHA: ${wahaOk ? "ok" : "inacessível"} (${groups} grupos)`,
      `Sessões OpenCode: ${sessions.length}`,
      `Owners: ${this.deps.store.listOwners().length}`,
      `Chats registrados: ${chats.length}`,
    ];
    return lines.join("\n");
  }

  private replyPermissions(): string {
    const rules = this.deps.store.listAlwaysRules();
    if (!rules.length) return "Nenhuma regra SEMPRE.";
    return `Regras SEMPRE:\n${rules.map((r) => `- [${r.tool}] ${r.pattern}`).join("\n")}`;
  }

  /**
   * /revoke <padrão> remove a regra SEMPRE cujo pattern casa (exato,
   * case-insensitive). Sem padrão: lista as 10 mais recentes.
   */
  private revoke(pattern: string): string {
    if (!pattern) {
      const recent = this.deps.store.listRecentAlwaysRules(10);
      return recent.length
        ? `Regras recentes:\n${recent.map((r) => `- [${r.tool}] ${r.pattern}`).join("\n")}\nUse /revoke <padrão> para remover.`
        : "Nenhuma regra SEMPRE.";
    }
    const lower = pattern.toLowerCase();
    const rule = this.deps.store
      .listAlwaysRules()
      .find((r) => r.pattern.toLowerCase() === lower);
    if (!rule) return "Nenhuma regra com esse padrão.";
    this.deps.store.removeAlwaysRule(rule.tool, rule.pattern);
    return `Regra revogada: [${rule.tool}] ${rule.pattern}`;
  }
}
