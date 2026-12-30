// Multi-agente (feat/multiagente-padme): fonte ÚNICA das constantes de
// agente — default, agente do dono, display e marker de resposta. O
// roteamento (qual agente atende qual chat) vive no store (chat_agents) +
// resolveAgentForChat aqui (regra do self-chat do dono).
import { isSelfChatAny } from "./config.js";

/** Agente default de TODOS os chats (decisão do Vicente: Padmé). */
export const DEFAULT_AGENT = "padme";

/** Agente FIXO do owner/self-chat (não sobrescrevível por /assign). */
export const OWNER_AGENT = "eduarda";

/** Mapa de display (um lugar só): id do agente → nome exibido no WhatsApp. */
export const AGENT_DISPLAY: Record<string, string> = {
  padme: "Padmé",
  eduarda: "Eduarda",
};

/**
 * Display de um agente: mapa conhecido; fallback = capitalize do id
 * (agentes novos aparecem com nome decente sem editar este arquivo).
 */
export function agentDisplay(agentId: string): string {
  const mapped = AGENT_DISPLAY[agentId];
  if (mapped !== undefined) return mapped;
  if (agentId === "") return agentId;
  return agentId.charAt(0).toUpperCase() + agentId.slice(1);
}

/** Marker de resposta do agente (padrão do bridge: `*<Display> :*`). */
export function responseMarkerFor(agentId: string): string {
  return `*${agentDisplay(agentId)} :*`;
}

/**
 * Todos os markers válidos de respostas do bridge (anti-eco): derivados do
 * mapa de display + fallback de qualquer id conhecido. Mensagem fromMe que
 * começa com QUALQUER um deles é eco — independente do agente do chat.
 */
export function allResponseMarkers(): string[] {
  return Object.keys(AGENT_DISPLAY).map(responseMarkerFor);
}

/** true se o texto começa com algum marker de resposta válido (anti-eco). */
export function matchesAnyResponseMarker(text: string): boolean {
  return allResponseMarkers().some((marker) => text.startsWith(marker));
}

/**
 * Agente efetivo de um chat (fonte única do roteamento — usada pelo bridge
 * em ensureSession/sendTo e pelos comandos /agents /assign):
 *   1. self-chat do bot (QUALQUER forma do JID — playbook LID/JID) →
 *      OWNER_AGENT fixo (assign é recusado antes de chegar aqui);
 *   2. atribuição do store (chat_agents);
 *   3. default (DEFAULT_AGENT).
 */
export function resolveAgentForChat(
  chatJid: string,
  deps: { store: { getAgentFor(chatJid: string): string }; botJids: readonly string[] },
): string {
  if (isSelfChatAny(chatJid, deps.botJids)) return OWNER_AGENT;
  return deps.store.getAgentFor(chatJid);
}

/**
 * Agente do chat + SINAL de origem ("default" vs "atribuído"/owner), para
 * exibições que diferenciam atribuição explícita de queda no default
 * (ex.: /chats mostra "→ Padmé (default)" só quando NÃO há atribuição).
 * Mesma fonte do roteamento: store (chat_agents) + regra do self-chat.
 */
export function resolveChatAgentInfo(
  chatJid: string,
  deps: { store: { getAssignedAgent(chatJid: string): string | undefined }; botJids: readonly string[] },
): { agent: string; isDefault: boolean } {
  if (isSelfChatAny(chatJid, deps.botJids)) return { agent: OWNER_AGENT, isDefault: false };
  const assigned = deps.store.getAssignedAgent(chatJid);
  if (assigned !== undefined) return { agent: assigned, isDefault: false };
  return { agent: DEFAULT_AGENT, isDefault: true };
}
