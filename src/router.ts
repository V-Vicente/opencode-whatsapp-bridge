// Roteador de mensagens (B3, feat/auto-chat-modes). Função PURA: sem I/O,
// dependências injetadas (contrato: docs/plans/contracts-auto-chat.md,
// seção Router). O wiring no bridge.ts é fase posterior (gestor), após
// Dev A (store) e Dev B (comandos) terminarem.
//
// Ordem dos checks (decisões do dono):
//   1. auto-chat (isSelfChat) → admin (console + comandos);
//   2. broadcast/status/newsletter → ignore SEMPRE, em ambos os modos;
//   3. grupos (@g.us): NUNCA entram via modo autônomo sem registro — só
//      com chatAccess registrada (em AMBOS os modos, access do registro);
//   4. resto (individual): por modo — restrito só registrado; autônomo
//      aceita não-registrado com access default "chat".
//
// Casamento de registro: EXATO por chatJid completo — um registro em
// "5511999@s.whatsapp.net" NÃO autoriza "5511999@lid" (documentado em
// test/router.test.ts; a tolerância LID/JID fica a cargo do comando
// /chat allow na hora do registro, não do roteador).

// Tipos compartilhados: types.ts é a FONTE (contrato contracts-auto-chat.md —
// NÃO redefinir aqui; divergência entre A/B/C consolidada na integração).
import type { BotMode, ChatAccess } from "./types.js";

export type RouteDecision =
  | { action: "admin" }                          // auto-chat (console + comandos)
  | { action: "prompt"; access: ChatAccess }     // vai p/ sessão do agente
  | { action: "ignore"; reason: string };        // log, sem reply

/**
 * Reasons de ignore EXPORTADOS (feat/owner-commands-anywhere): o bridge
 * compara o reason sem magic string. IGNORE_UNAUTHORIZED habilita a
 * liberalização Fase A (comando/decisão do DONO em chat não autorizado);
 * IGNORE_BROADCAST NUNCA liberaliza (ruído não executa comando).
 */
export const IGNORE_UNAUTHORIZED = "nao-autorizada";
export const IGNORE_BROADCAST = "broadcast/status";

/**
 * broadcast/status/newsletter → nunca roteia (ambos os modos).
 * `@meta.ai` (spike B0, Dev A): contas do WhatsApp AI — mensagens delas (e
 * menções a elas) não são conversas do dono; rotear seria injetar ruído
 * externo no agente. Coberto na matriz (test/router.test.ts).
 */
function isBroadcastOrStatus(chatJid: string): boolean {
  return (
    chatJid.endsWith("@broadcast") ||
    chatJid.endsWith("@newsletter") ||
    chatJid.endsWith("@meta.ai")
  );
}

function isGroup(chatJid: string): boolean {
  return chatJid.endsWith("@g.us");
}

export function routeDecision(
  msg: { chatJid: string },
  deps: {
    mode: BotMode;
    chatAccess(chatJid: string): ChatAccess | undefined;
    isSelfChat(chatJid: string): boolean;
  },
): RouteDecision {
  const { chatJid } = msg;

  // 1. auto-chat: console do dono — vence qualquer outro check.
  if (deps.isSelfChat(chatJid)) return { action: "admin" };

  // 2. broadcast/status/newsletter: ruído do WhatsApp — nunca roteia.
  if (isBroadcastOrStatus(chatJid)) return { action: "ignore", reason: IGNORE_BROADCAST };

  // 3. grupos: só com registro (decisão do dono — autônomo NÃO abre grupos).
  if (isGroup(chatJid)) {
    const access = deps.chatAccess(chatJid);
    if (access === undefined) return { action: "ignore", reason: IGNORE_UNAUTHORIZED };
    return { action: "prompt", access };
  }

  // 4. individual (e outros domínios não-broadcast): por modo.
  const access = deps.chatAccess(chatJid);
  if (access !== undefined) return { action: "prompt", access };
  if (deps.mode === "autonomous") return { action: "prompt", access: "chat" };
  return { action: "ignore", reason: IGNORE_UNAUTHORIZED };
}
