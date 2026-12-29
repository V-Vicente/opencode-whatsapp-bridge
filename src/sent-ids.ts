// Anti-eco por ID (ciclo 2, B4): o bridge grava os IDs das mensagens que ele
// mesmo envia (resposta/echo do sendText) e o classificador distingue:
// - "echo": fromMe + id no cache → é a própria bridge falando, descartar.
// - "self-chat-owner": fromMe + chat é o self-chat do dono → prompt do dono.
// - "from-me-other": fromMe nos demais casos (ex.: dono mandou de outro
//   aparelho em grupo) → tratado como "outro", o bridge decide.
//
// USO: no envio, APÓS o sendText responder, chamar `sentIds.record(id)`
// (o WAHA devolve o messageID); na recepção do webhook, chamar
// `isEcho(id)` antes de rotear. TTL de 10min cobre atrasos normais de
// entrega sem crescer sem limite.
import { isSelfChatAny as isSelfChatAnyExport } from "./config.js";

/**
 * Normaliza o id da mensagem para a chave do Baileys (parte do ID).
 * O WAHA devolve o id em formatos diferentes conforme o caminho:
 * - webhook (toWAMessage/buildMessageId): "true_<chat>_<keyId>" ou, em
 *   grupo, "true_<chat>_<keyId>_<participant>";
 * - POST /api/sendText no engine NOWEB: WAMessage cru do Baileys, com o id
 *   em `key.id` (só o `<keyId>`, ex.: "3EB0ABC...").
 * Comparar sempre pela mesma forma (o `<keyId>`) evita o mismatch que
 * causava o loop de eco no self-chat.
 */
export function normalizeMessageId(id: string): string {
  const value = id.trim();
  if (!value) return "";
  const parts = value.split("_");
  if ((parts[0] === "true" || parts[0] === "false") && parts.length >= 3) {
    return parts[2] ?? value;
  }
  return value;
}

const RECENT_TEXT_TTL_MS = 60_000;
const RECENT_TEXT_MAX = 20;

export class SentIds {
  private readonly map = new Map<string, number>();
  private readonly recentTexts: Array<{ text: string; ts: number }> = [];

  constructor(private readonly ttlMs: number = 10 * 60 * 1000) {}

  /** Registra o ID de uma mensagem enviada pela bridge. */
  record(id: string): void {
    const normalized = normalizeMessageId(id);
    if (!normalized) return;
    this.purge();
    this.map.set(normalized, Date.now());
  }

  /** true se o ID foi enviado pela bridge dentro do TTL. Faz purge antes. */
  isEcho(id: string): boolean {
    this.purge();
    const normalized = normalizeMessageId(id);
    if (!normalized) return false;
    const ts = this.map.get(normalized);
    if (ts === undefined) return false;
    // purge já removeu expirados; entrada válida dentro do TTL
    return Date.now() - ts <= this.ttlMs;
  }

  /**
   * Fallback de segurança: guarda o TEXTO das últimas mensagens enviadas
   * (janela curta). Cobre id ausente/imprevisível no retorno do sendText e
   * formatos exóticos do webhook — um eco idêntico à resposta recém-enviada
   * nunca deve virar "prompt do dono".
   */
  recordText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.purge();
    this.recentTexts.push({ text: trimmed, ts: Date.now() });
    while (this.recentTexts.length > RECENT_TEXT_MAX) this.recentTexts.shift();
  }

  /** true se o texto bate com uma mensagem enviada pela bridge na janela curta. */
  isEchoText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    this.purge();
    return this.recentTexts.some(
      (entry) => entry.text === trimmed && Date.now() - entry.ts <= RECENT_TEXT_TTL_MS,
    );
  }

  /** Remove entradas vencidas (chamado nas duas operações). */
  private purge(): void {
    const now = Date.now();
    for (const [id, ts] of this.map) {
      if (now - ts > this.ttlMs) this.map.delete(id);
    }
    for (let i = this.recentTexts.length - 1; i >= 0; i--) {
      const entry = this.recentTexts[i];
      if (entry !== undefined && now - entry.ts > RECENT_TEXT_TTL_MS) {
        this.recentTexts.splice(i, 1);
      }
    }
  }
}

export type FromMeClass = "echo" | "self-chat-owner" | "from-me-other";

/**
 * Classificador puro (testável sem WAHA) para mensagens fromMe=true.
 * `!fromMe` não é "from me" de verdade — devolve "from-me-other" por
 * convenção de tipo; o bridge só deve chamar quando fromMe=true.
 */
export function classifyFromMe(args: {
  fromMe: boolean;
  chatJid: string;
  id: string;
  /** Texto da mensagem: fallback de eco por conteúdo quando o id não casa. */
  text?: string;
  /** TODAS as formas do JID do bot (BOT_JID + me.id + me.lid — fix E2E G2). */
  botJids: readonly string[];
  sentIds: SentIds;
}): FromMeClass {
  if (args.fromMe && args.sentIds.isEcho(args.id)) return "echo";
  if (args.fromMe && args.text !== undefined && args.sentIds.isEchoText(args.text)) return "echo";
  if (args.fromMe && isSelfChatAnyExport(args.chatJid, args.botJids)) return "self-chat-owner";
  return "from-me-other";
}
