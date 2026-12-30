// Persistência SQLite (better-sqlite3): regras SEMPRE + sessão↔chat.
// Adaptado do owpenbot (MIT) para os contratos do v2.
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { normalizeUserPart } from "./config.js";
import { DEFAULT_AGENT } from "./agents.js";

/**
 * Remove o sufixo de device do JID ("5511:33@s.whatsapp.net" → "5511@..."),
 * como faz o próprio WAHA (normalizeJid em core/utils/jids).
 */
function stripDeviceSuffix(jid: string): string {
  return jid.replace(/:\d+(?=@)/, "");
}
import type { AlwaysRule, BotMode, ChatAccess } from "./types.js";

export type ChatKind = "chat" | "group";

export type ChatEntry = {
  chatJid: string;
  kind: ChatKind;
  name?: string;
};

type SessionRow = {
  chat_jid: string;
  session_id: string;
  updated_at: number;
};

export type ChatSession = {
  chatJid: string;
  sessionId: string;
  updatedAt: number;
};

/**
 * Glob simples dos contratos: "*" = curinga (no fim ou no meio);
 * pattern "*" (só curinga) casa tudo da tool; sem "*" casa exato.
 * "git status*" casa "git status" e "git status -s", não "git commit".
 */
export function globMatches(pattern: string, text: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(text);
}

export class BridgeStore {
  private db: Database.Database;

  constructor(dbPath: string, opts: { seedOwners?: string[] } = {}) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS always_rules (
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL,
        PRIMARY KEY (tool, pattern)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        chat_jid TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owners (
        jid TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS admins (
        jid TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS chats (
        chat_jid TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT,
        access TEXT NOT NULL DEFAULT 'full',
        persona_key TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        direction TEXT NOT NULL,
        sender TEXT,
        chat TEXT NOT NULL,
        text TEXT,
        session_id TEXT,
        media_metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp);
      CREATE TABLE IF NOT EXISTS bot_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lid_blacklist (
        chat_jid TEXT PRIMARY KEY,
        name TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_agents (
        chat_jid TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS config_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        actor_jid TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
    this.migrateChatsAccess();
    this.migrateChatsPersona();
    // Seed (ciclo 2): banco novo (owners vazia) herda OWNER_JIDS da env.
    // Backward compat: option opcional; banco existente nunca é re-semeado.
    const seed = opts.seedOwners ?? [];
    if (seed.length > 0 && this.countOwners() === 0) {
      for (const jid of seed) this.addOwner(jid);
    }
  }

  private countOwners(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM owners").get() as { n: number };
    return row.n;
  }

  // ---- owners (ciclo 2: multi-dono) ----

  listOwners(): string[] {
    const rows = this.db.prepare("SELECT jid FROM owners ORDER BY rowid").all() as Array<{ jid: string }>;
    return rows.map((r) => r.jid);
  }

  /** Idempotente (INSERT OR IGNORE): add duplicado não duplica nem falha. */
  addOwner(jid: string): void {
    this.db.prepare("INSERT OR IGNORE INTO owners (jid) VALUES (?)").run(jid);
  }

  /** true se removeu alguém (0 = owner não existia). */
  removeOwner(jid: string): boolean {
    return this.db.prepare("DELETE FROM owners WHERE jid = ?").run(jid).changes > 0;
  }

  // ---- chats registrados (ciclo 2: multi-chat) ----

  private rowToChatEntry(row: { chat_jid: string; kind: string; name: string | null }): ChatEntry {
    return row.name === null
      ? { chatJid: row.chat_jid, kind: row.kind as ChatKind }
      : { chatJid: row.chat_jid, kind: row.kind as ChatKind, name: row.name };
  }

  listChats(): ChatEntry[] {
    const rows = this.db
      .prepare("SELECT chat_jid, kind, name FROM chats ORDER BY rowid")
      .all() as Array<{ chat_jid: string; kind: string; name: string | null }>;
    return rows.map((r) => this.rowToChatEntry(r));
  }

  /**
   * Idempotente: re-add atualiza name/kind (upsert). `personaKey` (opcional)
   * agrupa todas as formas do mesmo contato (PN @c.us/@s.whatsapp.net + LID)
   * para /remove-chat remover a persona inteira; em conflito, preserva a
   * chave existente quando o novo add não traz uma. access default 'chat'
   * (feat/lid-autochat S6: novos registros nascem SEM execução; promoção
   * explícita via /chat allow <alvo> completo; existente é PRESERVADO).
   */
  addChat(chatJid: string, name?: string, personaKey?: string, access: ChatAccess = "chat"): void {
    this.upsertChat(chatJid, "chat", name, personaKey, access);
  }

  addGroup(chatJid: string, name: string): void {
    // Grupo-alvo legado: SEMPRE 'full' (contrato ciclo 2; não passa por /add-chat).
    this.upsertChat(chatJid, "group", name, undefined, "full");
  }

  /**
   * Registra uma forma alias (ex.: LID aprendido a partir do PN já
   * registrado) preservando nome/access/nível do contato. Não sobrescreve
   * linha existente (ON CONFLICT DO NOTHING); true = inseriu.
   */
  addChatAlias(chatJid: string, name: string | undefined, access: ChatAccess, personaKey?: string): boolean {
    const info = this.db
      .prepare(
        `INSERT INTO chats (chat_jid, kind, name, access, persona_key)
         VALUES (?, 'chat', ?, ?, ?)
         ON CONFLICT(chat_jid) DO NOTHING`,
      )
      .run(chatJid, name ?? null, access, personaKey ?? null);
    return info.changes > 0;
  }

  /**
   * Nome registrado do chat (feat/prompt-interlocutor T1) — lido NA HORA da
   * chamada (sem cache): re-/add-chat com outro nome já vale no próximo
   * prompt. Defensivo como getChatPersonaKey: desconhecido/NULL/branco →
   * undefined (prompt neutro).
   */
  getChatName(chatJid: string): string | undefined {
    const row = this.db.prepare("SELECT name FROM chats WHERE chat_jid = ?").get(chatJid) as
      | { name: string | null }
      | undefined;
    const name = row?.name?.trim();
    return name !== undefined && name !== "" ? name : undefined;
  }

  /** Chave da persona (telefone canônico) da linha; undefined p/ grupo/legado. */
  getChatPersonaKey(chatJid: string): string | undefined {
    const row = this.db.prepare("SELECT persona_key FROM chats WHERE chat_jid = ?").get(chatJid) as
      | { persona_key: string | null }
      | undefined;
    return row?.persona_key ?? undefined;
  }

  /**
   * Todas as formas de JID registradas do MESMO contato (PN ↔ LID). Usado
   * pelo /assign para o fold NA ESCRITA (decisão do Vicente, 2026-12: grava
   * a atribuição para todos os alias — a LEITURA getAssignedAgent continua
   * SEM fold, por contrato). Grupo (@g.us) não tem alias PN/LID → [].
   * Match: persona_key compartilhada (addChat/addChatAlias); fallback p/
   * registros legados sem persona_key: mesmo usuário (número, sem device)
   * entre chats não-grupo.
   */
  getAliasChatJids(chatJid: string): string[] {
    if (chatJid.endsWith("@g.us")) return [];
    const stripDevice = (jid: string): string => jid.replace(/:\d+(?=@)/, "");
    const user = stripDevice(chatJid).split("@")[0] ?? "";
    if (!user) return [];
    const rows = this.db
      .prepare("SELECT chat_jid, persona_key FROM chats WHERE kind = 'chat'")
      .all() as Array<{ chat_jid: string; persona_key: string | null }>;
    const personaKey = rows.find((r) => r.chat_jid === chatJid)?.persona_key ?? undefined;
    return rows
      .filter((r) => {
        if (personaKey !== undefined) return r.persona_key === personaKey;
        if (r.chat_jid === chatJid) return true;
        return (stripDevice(r.chat_jid).split("@")[0] ?? "") === user;
      })
      .map((r) => r.chat_jid);
  }

  /**
   * access default 'full' (decisão da integração): /add-chat e /add-group são
   * os comandos LEGADOS do ciclo 2 — comportamento atual = dono conversa
   * livre + PERMISSION_MODE (fluxo 'full'). Nível 'chat' (deny fixo nas
   * permissões) fica para autorizações NOVAS via /chat allow. Em conflito,
   * access existente é PRESERVADO (upsert só de kind/name).
   */
  private upsertChat(
    chatJid: string,
    kind: ChatKind,
    name: string | undefined,
    personaKey: string | undefined,
    access: ChatAccess,
  ): void {
    this.db
      .prepare(
        `INSERT INTO chats (chat_jid, kind, name, access, persona_key) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           persona_key = COALESCE(excluded.persona_key, chats.persona_key)`,
      )
      .run(chatJid, kind, name ?? null, access, personaKey ?? null);
  }

  /** true se removeu alguém (0 = chat não estava registrado). */
  removeChat(chatJid: string): boolean {
    return this.db.prepare("DELETE FROM chats WHERE chat_jid = ?").run(chatJid).changes > 0;
  }

  /** Todas as sessões registradas (para /status do ciclo 2). */
  listSessions(): ChatSession[] {
    const rows = this.db
      .prepare("SELECT chat_jid, session_id, updated_at FROM sessions ORDER BY rowid")
      .all() as SessionRow[];
    return rows.map((r) => ({ chatJid: r.chat_jid, sessionId: r.session_id, updatedAt: r.updated_at }));
  }

  /** Regras SEMPRE mais recentes (ordem de inserção, p/ /revoke sem padrão). */
  listRecentAlwaysRules(limit: number = 10): AlwaysRule[] {
    const rows = this.db
      .prepare("SELECT tool, pattern FROM always_rules ORDER BY rowid DESC LIMIT ?")
      .all(limit) as Array<{ tool: string; pattern: string }>;
    return rows.map((r) => ({ tool: r.tool, pattern: r.pattern }));
  }

  /**
   * Migração compatível (auto-chat-modes): coluna `access` em chats.
   * Idempotente — checa PRAGMA table_info antes do ALTER (DB legado e DB já
   * migrado seguem funcionando; chats registrados preservam dados, access
   * default 'chat').
   */
  private migrateChatsAccess(): void {
    const cols = this.db.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "access")) {
      this.db.exec("ALTER TABLE chats ADD COLUMN access TEXT NOT NULL DEFAULT 'chat'");
      // Chats LEGADOS (registrados antes do auto-chat) mantêm o comportamento
      // atual: dono conversa livre + permissões governadas por PERMISSION_MODE
      // = fluxo 'full'. access 'chat' (deny fixo nas permissões) fica só para
      // autorizações NOVAS via /chat allow ... conversar. Roda UMA vez, na
      // própria migração — toda linha pré-existente é legada por definição.
      this.db.exec("UPDATE chats SET access = 'full'");
    }
  }

  /** Migração compatível: coluna persona_key (formas do mesmo contato). */
  private migrateChatsPersona(): void {
    const cols = this.db.prepare("PRAGMA table_info(chats)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "persona_key")) {
      this.db.exec("ALTER TABLE chats ADD COLUMN persona_key TEXT");
    }
  }

  // ---- modo global e acesso por chat (feat/auto-chat-modes) ----

  getMode(): BotMode {
    const row = this.db.prepare("SELECT value FROM bot_config WHERE key = 'mode'").get() as
      | { value: string }
      | undefined;
    return row?.value === "autonomous" ? "autonomous" : "restricted";
  }

  setMode(mode: BotMode): void {
    this.db
      .prepare(
        "INSERT INTO bot_config (key, value) VALUES ('mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(mode);
  }

  /** undefined = chat não registrado. */
  getChatAccess(chatJid: string): ChatAccess | undefined {
    const row = this.db.prepare("SELECT access FROM chats WHERE chat_jid = ?").get(chatJid) as
      | { access: string }
      | undefined;
    if (row === undefined) return undefined;
    return row.access === "full" ? "full" : "chat";
  }

  /**
   * Upsert do access (contrato contracts-auto-chat.md): /chat allow precisa
   * autorizar chat AINDA NÃO registrado (auto-chat de número novo) — cria a
   * linha com kind 'chat' quando inexistente; em chat registrado altera
   * SOMENTE o access (kind/name preservados).
   */
  setChatAccess(chatJid: string, access: ChatAccess): void {
    this.db
      .prepare(
        `INSERT INTO chats (chat_jid, kind, name, access) VALUES (?, 'chat', NULL, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET access = excluded.access`,
      )
      .run(chatJid, access);
  }

  /**
   * Nega conversa: /chat deny (commands) — DELETE da linha do chat. deny =
   * chat volta a não existir na config → getChatAccess undefined → router
   * ignora (mesmo efeito do /remove-chat; coerente com o contrato).
   * true se removeu (0 = chat não estava registrado).
   */
  removeChatAccess(chatJid: string): boolean {
    return this.db.prepare("DELETE FROM chats WHERE chat_jid = ?").run(chatJid).changes > 0;
  }

  listAuthorizedChats(): Array<{
    chatJid: string;
    kind: string;
    name?: string;
    access: ChatAccess;
  }> {
    const rows = this.db
      .prepare("SELECT chat_jid, kind, name, access FROM chats ORDER BY rowid")
      .all() as Array<{ chat_jid: string; kind: string; name: string | null; access: string }>;
    return rows.map((r) => ({
      chatJid: r.chat_jid,
      kind: r.kind,
      ...(r.name !== null ? { name: r.name } : {}),
      access: r.access === "full" ? "full" : "chat",
    }));
  }

  // ---- admins (D5) ----

  listAdmins(): string[] {
    const rows = this.db.prepare("SELECT jid FROM admins ORDER BY rowid").all() as Array<{
      jid: string;
    }>;
    return rows.map((r) => r.jid);
  }

  /** Idempotente; jid normalizado para a user part (LID/JID, como owners). */
  addAdmin(jid: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO admins (jid) VALUES (?)")
      .run(normalizeUserPart(stripDeviceSuffix(jid)));
  }

  removeAdmin(jid: string): void {
    this.db.prepare("DELETE FROM admins WHERE jid = ?").run(normalizeUserPart(stripDeviceSuffix(jid)));
  }

  // ---- auditoria de configuração ----

  logConfigChange(actorJid: string, action: string, detail: string): void {
    this.db
      .prepare("INSERT INTO config_audit (ts, actor_jid, action, detail) VALUES (?, ?, ?, ?)")
      .run(Date.now(), normalizeUserPart(stripDeviceSuffix(actorJid)), action, detail);
  }

  /** Mais novo primeiro. */
  listConfigAudit(limit: number = 50): Array<{
    ts: number;
    actorJid: string;
    action: string;
    detail: string;
  }> {
    const rows = this.db
      .prepare("SELECT ts, actor_jid, action, detail FROM config_audit ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<{ ts: number; actor_jid: string; action: string; detail: string }>;
    return rows.map((r) => ({
      ts: r.ts,
      actorJid: r.actor_jid,
      action: r.action,
      detail: r.detail,
    }));
  }

  // ---- Blacklist de LIDs (feat/lid-autochat): anti-spam barato. Quando a
  // resolução LID→PN acontece e o PN NÃO é autorizado, o LID é gravado aqui
  // para descarte sem nova verificação (persistente entre restarts).

  /** Idempotente: re-add NÃO sobrescreve o nome já gravado. */
  blacklistLid(chatJid: string, name?: string): void {
    this.db
      .prepare(
        `INSERT INTO lid_blacklist (chat_jid, name, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_jid) DO NOTHING`,
      )
      .run(chatJid, name ?? null, new Date().toISOString());
  }

  isBlacklisted(chatJid: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM lid_blacklist WHERE chat_jid = ?").get(chatJid) !== undefined
    );
  }

  listBlacklist(): Array<{ chatJid: string; name?: string }> {
    const rows = this.db
      .prepare("SELECT chat_jid, name FROM lid_blacklist ORDER BY rowid")
      .all() as Array<{ chat_jid: string; name: string | null }>;
    return rows.map((r) => ({
      chatJid: r.chat_jid,
      ...(r.name !== null ? { name: r.name } : {}),
    }));
  }

  /** true se removeu (0 = não estava na blacklist). */
  removeBlacklist(chatJid: string): boolean {
    return this.db.prepare("DELETE FROM lid_blacklist WHERE chat_jid = ?").run(chatJid).changes > 0;
  }

  // ---- agente por chat (feat/multiagente-padme) ----

  /**
   * Agente atribuído ao chat OU o default (padme). Regra do self-chat do
   * dono (eduarda fixo) vive em resolveAgentForChat (src/agents.ts) — o
   * store é burro de propósito (não conhece botJids).
   */
  /**
   * SOMENTE a atribuição explícita da tabela chat_agents (sem fold no
   * default) — quem exibe "(default)" (ex.: /chats) precisa distinguir
   * "atribuído" de "caiu no default".
   */
  getAssignedAgent(chatJid: string): string | undefined {
    const row = this.db.prepare("SELECT agent FROM chat_agents WHERE chat_jid = ?").get(chatJid) as
      | { agent: string }
      | undefined;
    return row?.agent;
  }

  getAgentFor(chatJid: string): string {
    return this.getAssignedAgent(chatJid) ?? DEFAULT_AGENT;
  }

  /** Upsert idempotente (/assign pode re-atribuir). */
  setAgentFor(chatJid: string, agent: string): void {
    this.db
      .prepare(
        `INSERT INTO chat_agents (chat_jid, agent, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET agent = excluded.agent, updated_at = excluded.updated_at`,
      )
      .run(chatJid, agent, new Date().toISOString());
  }

  close(): void {
    this.db.close();
  }

  // ---- sessões (sessionID ↔ chatJid) ----

  upsertSession(chatJid: string, sessionId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (chat_jid, session_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(chatJid, sessionId, now);
  }

  getSession(chatJid: string): ChatSession | null {
    const row = this.db
      .prepare("SELECT chat_jid, session_id, updated_at FROM sessions WHERE chat_jid = ?")
      .get(chatJid) as SessionRow | undefined;
    return row ? { chatJid: row.chat_jid, sessionId: row.session_id, updatedAt: row.updated_at } : null;
  }

  /**
   * Reverse lookup sessionID → chatJid: entrega de retorno FORA do ciclo
   * prompt→resposta (background result de subagente — bug 2026-12-18).
   * Última row em caso de múltiplas (ORDER BY rowid DESC LIMIT 1).
   */
  findChatBySessionID(sessionID: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT chat_jid FROM sessions WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionID) as { chat_jid: string } | undefined;
    return row?.chat_jid;
  }

  // alias de leitura por chat (mesma chave primária)
  byChatJid(chatJid: string): ChatSession | null {
    return this.getSession(chatJid);
  }

  /** true se removeu (0 = não havia sessão para o chat). Usado pelo /reload. */
  deleteSession(chatJid: string): boolean {
    return this.db.prepare("DELETE FROM sessions WHERE chat_jid = ?").run(chatJid).changes > 0;
  }

  // ---- regras SEMPRE ----

  addAlwaysRule(tool: string, pattern: string): void {
    this.db
      .prepare(
        `INSERT INTO always_rules (tool, pattern) VALUES (?, ?)
         ON CONFLICT(tool, pattern) DO NOTHING`,
      )
      .run(tool, pattern);
  }

  listAlwaysRules(tool?: string, pattern?: string): AlwaysRule[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (tool !== undefined) {
      clauses.push("tool = ?");
      params.push(tool);
    }
    if (pattern !== undefined) {
      clauses.push("pattern = ?");
      params.push(pattern);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT tool, pattern FROM always_rules${where} ORDER BY tool, pattern`)
      .all(...params) as Array<{ tool: string; pattern: string }>;
    return rows.map((r) => ({ tool: r.tool, pattern: r.pattern }));
  }

  removeAlwaysRule(tool?: string, pattern?: string): number {
    if (tool === undefined && pattern === undefined) {
      return this.db.prepare("DELETE FROM always_rules").run().changes;
    }
    const clauses: string[] = [];
    const params: string[] = [];
    if (tool !== undefined) {
      clauses.push("tool = ?");
      params.push(tool);
    }
    if (pattern !== undefined) {
      clauses.push("pattern = ?");
      params.push(pattern);
    }
    return this.db.prepare(`DELETE FROM always_rules WHERE ${clauses.join(" AND ")}`).run(...params)
      .changes;
  }

  /** Primeira regra SEMPRE da tool cujo pattern casa o texto (ou undefined). */
  findAlwaysRule(tool: string, text: string): AlwaysRule | undefined {
    const rows = this.db
      .prepare("SELECT tool, pattern FROM always_rules WHERE tool = ?")
      .all(tool) as Array<{ tool: string; pattern: string }>;
    return rows.map((r) => ({ tool: r.tool, pattern: r.pattern })).find((rule) =>
      globMatches(rule.pattern, text),
    );
  }

  // ---- log de mensagens (rag-historico, W5) ----

  private rowToMessage(row: MessageDbRow): MessageLogRow {
    return {
      id: row.id,
      timestamp: row.timestamp,
      direction: row.direction as MessageDirection,
      ...(row.sender !== null ? { sender: row.sender } : {}),
      chat: row.chat,
      text: row.text ?? "",
      ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
      ...(row.media_metadata !== null ? { mediaMetadata: JSON.parse(row.media_metadata) } : {}),
    };
  }

  /**
   * Grava UMA mensagem (inbound ou outbound) no log. Nunca lança para o
   * chamador do fluxo: erro de validação/insert é problema do log, não do
   * ciclo prompt→resposta — quem chama decide logar o warn.
   */
  logMessage(entry: MessageLogEntry): MessageLogRow {
    const timestamp = entry.timestamp ?? Date.now();
    const media = entry.mediaMetadata === undefined ? null : JSON.stringify(entry.mediaMetadata);
    const info = this.db
      .prepare(
        `INSERT INTO messages (timestamp, direction, sender, chat, text, session_id, media_metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        timestamp,
        entry.direction,
        entry.sender ?? null,
        entry.chat,
        entry.text.slice(0, MAX_MESSAGE_LOG_TEXT),
        entry.sessionId ?? null,
        media,
      );
    return {
      id: Number(info.lastInsertRowid),
      timestamp,
      direction: entry.direction,
      ...(entry.sender !== undefined ? { sender: entry.sender } : {}),
      chat: entry.chat,
      text: entry.text,
      ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
      ...(entry.mediaMetadata !== undefined ? { mediaMetadata: entry.mediaMetadata } : {}),
    };
  }

  /** Log mais recente primeiro (diagnóstico/testes; sem paginação por enquanto). */
  listMessages(limit: number = 50): MessageLogRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, timestamp, direction, sender, chat, text, session_id, media_metadata FROM messages ORDER BY id DESC LIMIT ?",
      )
      .all(limit) as MessageDbRow[];
    return rows.map((r) => this.rowToMessage(r));
  }
}

// ---- log de mensagens (rag-historico, W5) ----

export type MessageDirection = "inbound" | "outbound";

export type MessageLogEntry = {
  direction: MessageDirection;
  chat: string;
  text: string;
  timestamp?: number;
  sender?: string;
  sessionId?: string;
  /** Objeto livre serializado em JSON na coluna media_metadata. */
  mediaMetadata?: unknown;
};

export type MessageLogRow = MessageLogEntry & { id: number; timestamp: number };

type MessageDbRow = {
  id: number;
  timestamp: number;
  direction: string;
  sender: string | null;
  chat: string;
  text: string | null;
  session_id: string | null;
  media_metadata: string | null;
};

export const MAX_MESSAGE_LOG_TEXT = 64 * 1024;
