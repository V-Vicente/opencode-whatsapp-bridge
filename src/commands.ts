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
import { DEFAULT_AGENT, agentDisplay } from "./agents.js";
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
  /**
   * Resolve LIDs conhecidos para um número E.164 (só dígitos) varrendo os
   * grupos da sessão no WAHA. Opcional: fakes/adapters antigos sem isso
   * registram só as formas PN; o LID é aprendido no primeiro inbound.
   */
  findLidsByPhone?(phone: string): Promise<string[]>;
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
   * /reset (global, feat/reset-global-selfchat): derruba TODAS as sessões
   * gerenciadas pelo bridge (injetada pelo bridge — resetAllSessions, mesma
   * mecânica de fila do /reload, itera o store). Retorna a CONTAGEM de
   * sessões derrubadas com sucesso. Opcional: build sem wiring responde erro
   * claro em vez de quebrar.
   */
  resetAllSessions?: () => Promise<number>;
  /**
   * Store dos modos do auto-chat (injetado; testes usam fake). Default: o
   * BridgeStore em `store` (que, pós-integração do Dev A, implementa ModesStore).
   */
  modes?: ModesStore;
  // ---- multi-agente (feat/multiagente-padme, injetados pelo wiring) ----
  /** Agentes atribuíveis: *.md de PRIMEIRO nível de ~/.config/opencode/agents. */
  availableAgents?: string[];
  /** Agente atual do chat (resolveAgentForChat — default padme, self-chat eduarda). */
  currentAgent?(chatJid: string): string;
  /**
   * Agente do chat + sinal de origem p/ /chats (resolveChatAgentInfo):
   * "→ Padmé (default)" só quando NÃO há atribuição explícita. Opcional:
   * build sem wiring exibe só o agente efetivo (currentAgent), sem marker.
   */
  chatAgentInfo?(chatJid: string): { agent: string; isDefault: boolean };
  /** Upsert da atribuição (store.setAgentFor). */
  setAgentFor?(chatJid: string, agent: string): void;
  /** true quando o chat é o self-chat do dono (assign recusado — eduarda fixo). */
  isSelfChat?(chatJid: string): boolean;
  /** Derruba a sessão atual do chat (mecânica /reset — recria no próximo prompt). */
  dropChatSession?(chatJid: string): Promise<string>;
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

/**
 * Normaliza número digitado pelo dono para E.164 só dígitos (ex.:
 * "47 93384-0511" → "5547933840511"; "+55 47 93384-0511" → idem).
 * Aceita 10/11 dígitos locais (DDD + número) e prefixa DDI 55; aceita 12/13
 * dígitos começando em 55; com "+" aceita E.164 (10..15 dígitos). Qualquer
 * coisa incompleta/ambígua (ex.: "47") → null (o comando pede o número
 * completo em vez de gravar um JID falso como "47@s.whatsapp.net").
 */
export function normalizePhoneNumber(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (!/^[+\d\s\-().]+$/.test(value)) return null;
  // "+" só é aceito no começo (E.164).
  if (value.indexOf("+", 1) !== -1) return null;
  const hasPlus = value.startsWith("+");
  const digits = value.replace(/\D/g, "");
  if (hasPlus) {
    return digits.length >= 10 && digits.length <= 15 ? digits : null;
  }
  if (digits.length === 10 || digits.length === 11) return `55${digits}`;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55")) return digits;
  return null;
}

const INVALID_PHONE_REPLY =
  "Número inválido ou incompleto. Informe DDI + DDD + número (ex.: +55 47 93384-0511).";

/**
 * Separa os argumentos de /add-chat em identificador (número que pode ter
 * espaços/pontuação ou JID) e nome opcional. Ex.: ["47", "93384-0511",
 * "Eduarda"] → identifier "47 93384-0511", name "Eduarda".
 */
function parseAddChatArgs(args: string[]): { identifier: string; name?: string } {
  const first = args[0];
  if (first === undefined) return { identifier: "" };
  if (first.includes("@")) {
    const name = args.slice(1).join(" ").trim();
    return name ? { identifier: first, name } : { identifier: first };
  }
  const phoneToken = /^[+(]?\d[\d\s\-().]*$/;
  let end = 0;
  const parts: string[] = [];
  let token: string | undefined = args[end];
  while (token !== undefined && phoneToken.test(token)) {
    parts.push(token);
    end += 1;
    token = args[end];
  }
  if (end === 0) {
    return { identifier: args.join(" ") };
  }
  const identifier = parts.join(" ");
  const name = args.slice(end).join(" ").trim();
  return name ? { identifier, name } : { identifier };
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
  "/remove-chat <número|nome|jid>",
  "/groups — grupos do WhatsApp",
  "/add-group <nome>",
  "/remove-group <nome>",
  "/status — status geral",
  "/permissions — regras SEMPRE",
  "/revoke [padrão]",
  "/agents — agentes disponíveis + o agente atual deste chat",
  "/assign <id|nome> [chat|nome] — atribui agente ao chat (troca vale no próximo prompt)",
  "/reload — recarrega a sessão do chat (contexto novo)",
  "/reset — reseta todas as sessões (self-chat do dono)",
  "/chat status — modo do bot + conversas autorizadas",
  "/chat allow <número|nome> [conversar|completo] — promo/rebaixa access",
  "(novos chats nascem com access 'chat' — sem execução; promoção manual via /chat allow)",
  "/chat deny <número|nome>",
  "/blacklist — lista a blacklist de contatos bloqueados",
  "/blacklist-add <número|jid> [nome]",
  "/blacklist-remove <número|jid|nome>",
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
        const parsed = parseAddChatArgs(args);
        return { handled: true, reply: await this.addChat(parsed.identifier, parsed.name) };
      }
      case "remove-chat":
        return { handled: true, reply: await this.removeChat(args.join(" ")) };
      case "groups":
        return { handled: true, reply: await this.replyGroups() };
      case "add-group":
        return { handled: true, reply: await this.addGroup(args.join(" ")) };
      case "remove-group":
        return { handled: true, reply: this.removeGroup(args.join(" ")) };
      case "blacklist":
        return { handled: true, reply: this.replyBlacklist() };
      case "blacklist-add": {
        const parsed = parseAddChatArgs(args);
        return { handled: true, reply: this.addBlacklist(parsed.identifier, parsed.name) };
      }
      case "blacklist-remove":
        return { handled: true, reply: this.removeBlacklist(args.join(" ")) };
      case "status":
        return { handled: true, reply: await this.replyStatus() };
      case "permissions":
        return { handled: true, reply: this.replyPermissions() };
      case "reload": {
        // Argumento extra é aceito e IGNORADO (sem semântica inventada).
        return { handled: true, reply: await this.reload(ctx.chatJid) };
      }
      case "agents": {
        return { handled: true, reply: this.replyAgents(ctx.chatJid) };
      }
      case "assign": {
        return { handled: true, reply: await this.assignAgent(args, ctx) };
      }
      case "reset": {
        // /reset é comando de DONO (guarda global acima — não-dono recebe
        // DENIED_REPLY e nada é resetado) E só vale no SELF-CHAT do dono:
        // o efeito é GLOBAL (derruba todas as sessões), então num chat comum
        // — mesmo sendo dono — recusa com mensagem de uso.
        return { handled: true, reply: await this.reset(ctx) };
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
    // Sem subcomando (/chat a seco): responde com o STATUS (mesmo output de
    // /chat status) + dica de uso — ajuda útil em vez de usage cru.
    if (sub === "status" || sub === "list" || sub === "") {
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
      if (sub === "") {
        lines.push("Dica: /chat allow <número|nome> [conversar|completo] | /chat deny <número|nome>");
      }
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

  // ---- blacklist de LIDs (feat/lid-autochat S4) ----

  private replyBlacklist(): string {
    const entries = this.deps.store.listBlacklist();
    if (!entries.length) return "Blacklist vazia.";
    return `Blacklist:\n${entries
      .map((b) => `- ${b.chatJid}${b.name ? ` (${b.name})` : ""}`)
      .join("\n")}`;
  }

  /**
   * /blacklist-add <número|jid> [nome]: número E.164 vira PN
   * @s.whatsapp.net; JID explícito (@lid, etc.) é gravado como veio (mesmo
   * padrão do /add-chat). Idempotente (re-add não duplica nem apaga o nome).
   */
  private addBlacklist(raw: string, name?: string): string {
    const value = raw.trim();
    if (!value) return "Uso: /blacklist-add <número|jid> [nome]";
    let jid: string | null = null;
    if (value.includes("@")) {
      const compact = value.replace(/\s+/g, "");
      const [userRaw, ...rest] = compact.split("@");
      const domain = (rest.join("@") || "").toLowerCase();
      if ((domain === "s.whatsapp.net" || domain === "c.us") && /^\d+$/.test(userRaw ?? "")) {
        const phone = normalizePhoneNumber(userRaw ?? "");
        if (phone === null) return INVALID_PHONE_REPLY;
        jid = `${phone}@s.whatsapp.net`;
      } else {
        jid = stripDeviceSuffix(compact);
      }
    } else {
      const phone = normalizePhoneNumber(value);
      if (phone === null) return INVALID_PHONE_REPLY;
      jid = `${phone}@s.whatsapp.net`;
    }
    if (jid === null) return "Uso: /blacklist-add <número|jid> [nome]";
    if (this.deps.store.isBlacklisted(jid)) return "Esse contato já está na blacklist.";
    this.deps.store.blacklistLid(jid, name);
    return `Adicionado à blacklist: ${jid}${name ? ` (${name})` : ""}`;
  }

  /**
   * /blacklist-remove <número|jid|nome>: PN/LID casam por user-part (sem
   * device); nome casa case-insensitive — match ÚNICO remove, múltiplos
   * listam os candidatos (desambiguação), nenhum → "não encontrado".
   */
  private removeBlacklist(rawQuery: string): string {
    const query = rawQuery.trim();
    if (!query) return "Uso: /blacklist-remove <número|jid|nome>";
    const entries = this.deps.store.listBlacklist();
    const userOf = (jid: string): string => stripDeviceSuffix(jid).split("@")[0] ?? "";

    let targets: Array<{ chatJid: string; name?: string }> = [];
    if (query.includes("@")) {
      const compact = query.replace(/\s+/g, "");
      const targetUser = userOf(compact);
      targets = entries.filter((b) => b.chatJid === compact || userOf(b.chatJid) === targetUser);
    } else {
      const phone = normalizePhoneNumber(query);
      if (phone !== null) {
        targets = entries.filter((b) => userOf(b.chatJid) === phone);
      }
      if (targets.length === 0) {
        const lower = query.toLowerCase();
        targets = entries.filter((b) => (b.name ?? "").toLowerCase() === lower);
      }
    }

    if (targets.length === 0) return "Não encontrado na blacklist.";
    if (targets.length > 1) {
      return (
        "Vários contatos na blacklist com esse nome — especifique o JID:\n" +
        targets.map((b) => `- ${b.chatJid}${b.name ? ` (${b.name})` : ""}`).join("\n")
      );
    }
    this.deps.store.removeBlacklist(targets[0]!.chatJid);
    return `Removido da blacklist: ${targets[0]!.chatJid}`;
  }

  // ---- multi-agente (feat/multiagente-padme) ----

  private agentsReady(): boolean {
    return (
      this.deps.availableAgents !== undefined &&
      this.deps.setAgentFor !== undefined &&
      this.deps.currentAgent !== undefined
    );
  }

  /** Lista numerada dos agentes atribuíveis + agente atual do chat. */
  private replyAgents(chatJid: string): string {
    if (!this.agentsReady()) {
      return "Multi-agente indisponível nesta build — atualize o bridge.";
    }
    const ordered = this.orderedAgentsList();
    const lines = ordered.map(
      (id, i) => `${i + 1}. ${id}${id === DEFAULT_AGENT ? " (default)" : ""}`,
    );
    const current = this.deps.currentAgent!(chatJid);
    return [
      "Agentes disponíveis:",
      ...lines,
      `Agente atual deste chat: ${current} (${agentDisplay(current)})`,
    ].join("\n");
  }

  /**
   * Fonte ÚNICA da numeração de agentes: default primeiro ("1. padme
   * (default)"), resto em ordem alfabética (readdirSync sozinho ordenaria
   * eduarda antes de padme). CONTRATO id ↔ agente: /agents e /assign
   * DERIVAM AMBOS deste método — o número exibido em /agents é exatamente
   * o aceito por /assign <n> (resolvido como ordered[n-1]).
   */
  private orderedAgentsList(): string[] {
    const ordered = [...this.deps.availableAgents!];
    const di = ordered.indexOf(DEFAULT_AGENT);
    if (di > 0) ordered.unshift(ordered.splice(di, 1)[0]!);
    return ordered;
  }

  /**
   * /assign <id|nome> [chat|nome]: id é o NÚMERO da lista de /agents ou o
   * nome do agente (ex. "padme"). Alvo: chat atual (sem 2º arg) ou resolvido
   * por número/nome/JID (resolveChatTarget, mesmo padrão do /chat allow).
   * Self-chat do dono → recusa (eduarda é FIXO). Upsert + drop da sessão
   * (próximo prompt abre sessão nova com o agente novo).
   */
  private async assignAgent(args: string[], ctx: CommandContext): Promise<string> {
    if (!this.agentsReady() || this.deps.isSelfChat === undefined) {
      return "Multi-agente indisponível nesta build — atualize o bridge.";
    }
    const available = this.deps.availableAgents!;
    const token = (args[0] ?? "").trim();
    let agent: string | null = null;
    if (/^\d+$/.test(token)) {
      const idx = Number.parseInt(token, 10) - 1;
      agent = this.orderedAgentsList()[idx] ?? null;
    } else if (available.includes(token.toLowerCase())) {
      agent = token.toLowerCase();
    }
    if (agent === null) {
      return `Agente inválido: "${token}". Use /agents para ver a lista.`;
    }
    const targetQuery = args.slice(1).join(" ").trim();
    const target = targetQuery ? this.resolveChatTarget(targetQuery) : ctx.chatJid;
    if (!target) {
      return `Chat não encontrado: "${targetQuery}". Use número, JID ou nome registrado.`;
    }
    if (this.deps.isSelfChat(target)) {
      return "O self-chat do dono é SEMPRE Eduarda — não pode ser reatribuído.";
    }
    // Fold NA ESCRITA (decisão do Vicente, fix PN ↔ LID): a mesma pessoa
    // aparece como dois chats (PN e LID); roteamento é por JID exato, então
    // gravamos a MESMA atribuição para todos os alias do contato. Grupos
    // não têm alias (getAliasChatJids → []). A leitura segue SEM fold.
    const aliases = this.deps.store.getAliasChatJids(target).filter((j) => j !== target);
    const allTargets = [target, ...aliases];
    for (const jid of allTargets) {
      this.deps.setAgentFor!(jid, agent); // upsert idempotente
    }
    this.deps.store.logConfigChange(
      ctx.senderJid,
      "agent.assign",
      `${allTargets.join(",")} agent=${agent}`,
    );
    const drop = this.deps.dropChatSession;
    if (drop !== undefined) {
      try {
        // sessão nova no próximo prompt (evita histórico cruzado) — de CADA JID gravado
        for (const jid of allTargets) await drop(jid);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return `Agente ${agentDisplay(agent)} atribuído ao chat ${target}, mas houve erro ao descartar a sessão: ${msg}`;
      }
    }
    const aliasNote =
      aliases.length === 0
        ? ""
        : aliases.length === 1
          ? ` (+1 alias: ${aliases[0]})`
          : ` (+${aliases.length} aliases: ${aliases.join(", ")})`;
    return `Agente ${agentDisplay(agent)} atribuído ao chat ${target}${aliasNote}.`;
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

  // ---- reset ----

  /**
   * /reset GLOBAL (feat/reset-global-selfchat): só no self-chat do dono
   * (isSelfChat — botJids, regra de agents.ts/bridge). Derruba TODAS as
   * sessões do store via resetAllSessions (injetada pelo bridge) e responde
   * com a contagem real. 0 sessões → "Nenhuma sessão ativa para resetar."
   * (mais claro que "0 sessões resetadas." — não sugere ação executada).
   */
  private async reset(ctx: CommandContext): Promise<string> {
    const isSelfChat = this.deps.isSelfChat;
    const resetAll = this.deps.resetAllSessions;
    if (isSelfChat === undefined || resetAll === undefined) {
      return "Reset indisponível nesta build — atualize o bridge.";
    }
    if (!isSelfChat(ctx.chatJid)) {
      return "/reset só funciona no seu self-chat — reseta TODAS as sessões.";
    }
    try {
      const n = await resetAll();
      if (n === 0) return "Nenhuma sessão ativa para resetar.";
      return n === 1 ? "1 sessão resetada." : `${n} sessões resetadas.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Erro ao reiniciar sessões: ${msg}`;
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
      .map((c) => `- ${c.chatJid}${c.name ? ` (${c.name})` : ""} [${c.kind}] → ${this.chatAgentLabel(c.chatJid)}`)
      .join("\n")}`;
  }

  /** Display do agente do chat p/ /chats, com "(default)" só na queda no default. */
  private chatAgentLabel(chatJid: string): string {
    const info = this.deps.chatAgentInfo?.(chatJid);
    if (info !== undefined) {
      return info.isDefault ? `${agentDisplay(info.agent)} (default)` : agentDisplay(info.agent);
    }
    // Build antiga (sem wiring do sinal): mostra o agente efetivo, sem marker.
    const current = this.deps.currentAgent?.(chatJid);
    return current !== undefined ? agentDisplay(current) : "desconhecido";
  }

  private async addChat(raw: string, name?: string): Promise<string> {
    const value = raw.trim();
    if (!value) return "Uso: /add-chat <número> [nome]";

    let phone: string | null = null;
    let forms: string[] = [];
    let personaKey: string | undefined;

    if (value.includes("@")) {
      const compact = value.replace(/\s+/g, "");
      const [userRaw, ...rest] = compact.split("@");
      const user = userRaw ?? "";
      const domain = (rest.join("@") || "").toLowerCase();
      if ((domain === "s.whatsapp.net" || domain === "c.us") && /^\d+$/.test(user)) {
        phone = normalizePhoneNumber(user);
        if (phone === null) return INVALID_PHONE_REPLY;
      } else {
        // JID explícito (@lid, etc.): registra a forma informada como veio.
        const jid = stripDeviceSuffix(compact);
        forms = [jid];
        if (domain === "lid") personaKey = `lid:${user}`;
      }
    } else {
      phone = normalizePhoneNumber(value);
      if (phone === null) return INVALID_PHONE_REPLY;
    }

    let warning = "";
    if (phone !== null) {
      personaKey = phone;
      // PN chega do WAHA como @c.us (ensureSuffix/toCusFormat) e também é
      // usado como @s.whatsapp.net no store/WAHA groups; registramos ambas
      // as formas para o router (casamento exato por chatJid) admitir as duas.
      const pnForms = [`${phone}@s.whatsapp.net`, `${phone}@c.us`];
      let lidForms: string[] = [];
      const resolver = this.deps.waha.findLidsByPhone;
      if (resolver !== undefined) {
        try {
          const resolved = await resolver.call(this.deps.waha, phone);
          lidForms = resolved
            .filter((j) => j.endsWith("@lid"))
            .map((j) => stripDeviceSuffix(j.trim()));
        } catch (err) {
          warning = `
Aviso: não consegui resolver o LID no WAHA (${
            err instanceof Error ? err.message : String(err)
          }); registrei só as formas de número — o LID será aprendido no primeiro contato.`;
        }
      }
      forms = [...pnForms, ...lidForms];
    }

    const uniqueForms = [...new Set(forms.filter((f) => f !== ""))];
    if (uniqueForms.length === 0) return INVALID_PHONE_REPLY;

    const existing = new Set(this.deps.store.listChats().map((c) => c.chatJid));
    if (uniqueForms.every((f) => existing.has(f))) {
      return "Esse chat já está registrado.";
    }
    for (const form of uniqueForms) {
      this.deps.store.addChat(form, name, personaKey);
    }
    const primary = phone !== null ? `${phone}@s.whatsapp.net` : uniqueForms[0];
    const extra = uniqueForms.filter((f) => f !== primary);
    const lines = [`Chat registrado: ${primary}${name ? ` (${name})` : ""}`];
    if (extra.length > 0) lines.push(`Formas registradas: ${extra.join(", ")}`);
    return lines.join("\n") + warning;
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

  /**
   * Remove TODAS as formas registradas da mesma persona (PN @c.us/
   * @s.whatsapp.net + LID): casa por JID/número/nome, agrupa por persona_key
   * e, para registros legados sem chave, expande por nome/idêntico de
   * usuário. Números passam pelo mesmo normalizador do /add-chat.
   */
  private async removeChat(rawQuery: string): Promise<string> {
    const query = rawQuery.trim();
    if (!query) return "Uso: /remove-chat <número|nome|jid>";
    const chats = this.deps.store.listChats();
    const matched = new Set<string>();

    if (query.includes("@")) {
      const compact = query.replace(/\s+/g, "");
      const target = stripDeviceSuffix(compact);
      const targetUser = userPart(target);
      for (const c of chats) {
        const cUser = userPart(stripDeviceSuffix(c.chatJid));
        if (c.chatJid === target || cUser === targetUser) matched.add(c.chatJid);
      }
    } else {
      const phone = normalizePhoneNumber(query);
      if (phone !== null) {
        for (const c of chats) {
          if (userPart(stripDeviceSuffix(c.chatJid)) === phone) matched.add(c.chatJid);
        }
        const resolver = this.deps.waha.findLidsByPhone;
        if (resolver !== undefined) {
          try {
            const lids = await resolver.call(this.deps.waha, phone);
            const lidUsers = new Set(lids.map((l) => userPart(stripDeviceSuffix(l.trim()))));
            for (const c of chats) {
              if (lidUsers.has(userPart(stripDeviceSuffix(c.chatJid)))) matched.add(c.chatJid);
            }
          } catch {
            // degradação: persona_key/nome ainda removem as formas conhecidas
          }
        }
      }
      if (matched.size === 0) {
        const lower = query.toLowerCase();
        for (const c of chats) {
          if ((c.name ?? "").toLowerCase() === lower) matched.add(c.chatJid);
        }
      }
    }

    if (matched.size === 0) return "Chat não encontrado.";
    const chatRows = chats.filter((c) => matched.has(c.chatJid) && c.kind !== "group");
    if (chatRows.length === 0) return "Use /remove-group para grupos.";

    const personaKeys = new Set<string>();
    const names = new Set<string>();
    const users = new Set<string>();
    for (const row of chatRows) {
      const key = this.deps.store.getChatPersonaKey(row.chatJid);
      if (key) personaKeys.add(key);
      if (row.name) names.add(row.name.toLowerCase());
      users.add(userPart(stripDeviceSuffix(row.chatJid)));
    }

    const toRemove = new Set(chatRows.map((r) => r.chatJid));
    for (const c of chats) {
      if (c.kind === "group" || toRemove.has(c.chatJid)) continue;
      const key = this.deps.store.getChatPersonaKey(c.chatJid);
      const samePersona = key !== undefined && personaKeys.has(key);
      const sameUser = users.has(userPart(stripDeviceSuffix(c.chatJid)));
      const sameName =
        c.name !== undefined &&
        names.has(c.name.toLowerCase()) &&
        (personaKeys.size === 0 || key === undefined || personaKeys.has(key));
      if (samePersona || sameUser || sameName) toRemove.add(c.chatJid);
    }

    const removed = [...toRemove];
    for (const jid of removed) this.deps.store.removeChat(jid);
    return removed.length === 1
      ? `Chat removido: ${removed[0]}`
      : `Chats removidos: ${removed.join(", ")}`;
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
