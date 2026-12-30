// Bridge core (B3): filtro de grupo, dono, anti-eco, fila por sessão,
// prompt → resposta no grupo. Caminho crítico do MVP.
//
// Divergências SDK 1.19.6 encontradas (confirmar no spike A1, docs/architecture.md):
// 1. `SessionCreateData.body` NÃO tipa campo `permission` — o formato
//    `permission: [{permission:"*",pattern:"*",action}]` dos contratos não
//    existe tipado no body de session.create do SDK 1.19.6 (só existe
//    `permission` tipado em config/agent: `{"bash": action, ...}`).
//    O bridge NÃO decide isso: recebe um OpenCodeClient injetado e passa a
//    action desejada; quem implementa o cliente real (integração com SDK)
//    resolve o campo certo. Teste do SDK real é responsabilidade do A1.
// 2. Evento de permissão no SDK é `permission.updated` (não `permission.asked`).
//    A interface PermissionHandler mantém o nome do contrato; B4 adapta.
import type { Logger } from "pino";

import { parseDecision } from "./decisions.js";
import { isSelfChat, isSelfChatAny, withResponseMarker, type Config } from "./config.js";
import { matchesAnyResponseMarker, resolveAgentForChat, responseMarkerFor } from "./agents.js";
import { IGNORE_UNAUTHORIZED, routeDecision } from "./router.js";
import type { BridgeStore } from "./store.js";
import { SentIds, classifyFromMe as classifyFromMeSentIds, type FromMeClass as SentFromMeClass } from "./sent-ids.js";
import type { InboundMessage, PermissionDecision, PermissionEvent, PermissionMode } from "./types.js";
import {
  MediaService,
  mediaFallbackMessage,
  mediaPromptAddendum,
  MediaUnsupportedError,
  type MediaAttachment,
} from "./media.js";
import { MediaTooLargeError } from "./waha-client.js";
import type { MessageLogger } from "./message-log.js";

// ---- Contratos de injeção (implementados por outros módulos) ----

/** Ação de permissão enviada na criação da sessão, conforme PERMISSION_MODE. */
export type PermissionAction = "ask" | "deny" | "allow";

/** Partes de prompt/resposta (subconjunto do SDK relevante ao bridge). */
export type PromptPart = { type: string; text?: string; ignored?: boolean };

/**
 * Cliente OpenCode injetável. A implementação real (SDK 1.19.x) vive fora
 * deste módulo; fakes cobrem os testes. Ver comentário de cabeçalho sobre
 * o campo `permission` no session.create.
 */
export interface OpenCodeClient {
  createSession(opts: {
    permissionAction: PermissionAction;
    directory?: string;
    /** Agente do chat (feat/multiagente-padme): incluído no body quando presente. */
    agent?: string;
  }): Promise<{
    sessionID: string;
  }>;
  /**
   * Envia parts de texto; retorna as parts da resposta do assistente.
   * `opts.timeoutMs` (feat/media): sobrescreve o timeout do construtor
   * (prompt com mídia usa PROMPT_MEDIA_TIMEOUT_MS, maior).
   */
  prompt(
    sessionID: string,
    parts: Array<{ type: "text"; text: string }>,
    opts?: { timeoutMs?: number },
  ): Promise<PromptPart[]>;
  /**
   * Opcional: registra sessionID como "própria" no cliente real (filtro do
   * stream SSE global). Usado no REUSO de sessão persistida no store — após
   * restart, sem isso todo permission.asked da sessão real é descartado e a
   * sessão trava em busy (bug pós-E2E 2026-12-18).
   */
  markOwnSession?(sessionID: string): void;
  /**
   * Opcional (fix 2026-12-30): true quando há execução em andamento na
   * árvore da sessão (subagente). Implementado só pelo cliente real
   * (OpencodeHttpClient); fakes antigos degradam para false (?.) e o
   * fallback de vazio real permanece.
   */
  hasActiveDescendants?(sessionID: string): boolean;
}

/** Adapter de canal (implementado por waha-client.ts, B2). */
/**
 * Resultado opcional de um envio: id(s) da(s) mensagem(ns) criadas no WAHA
 * (POST /api/sendText retorna WAMessage com `id` — fonte 2026.11.1). Aditivo
 * e backward-compatible: adapters antigos podem continuar devolvendo void.
 */
export type SendResult = { id?: string; ids?: string[] };

export interface ChannelAdapter {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Chunking é responsabilidade do adapter; retorno com ids é opcional. */
  sendMessage(chatJid: string, text: string): Promise<SendResult | void>;
  onMessage(cb: (msg: InboundMessage) => void): void;
  /**
   * Opcional: identidade da sessão WAHA (GET /api/{session}/me → {id, lid}).
   * O bridge usa para reconhecer o auto-chat em TODAS as formas do JID do
   * bot (@c.us E @lid, fix E2E G2). Ausente/falhando = degrada para o
   * BOT_JID do env (self-chat @lid não casa — documentado em teste).
   */
  getSessionMe?(): Promise<{ id?: string; lid?: string }>;
  /**
   * Opcional (feat/lid-autochat): resolve LID → PN (E.164 só dígitos) para o
   * auto-atendimento de chat @lid não autorizado. Ausente/falhando = caminho 3
   * (descarte com log e sugestão de /add-chat manual; NUNCA blacklist).
   */
  findPhoneByLid?(lid: string): Promise<string | undefined>;
  /**
   * Opcional (feat/lid-autochat S5): nome do contato na WAHA (chats list) para
   * gravar junto na blacklist. Ausente/falhando = grava sem nome (nunca falha
   * o fluxo por causa do nome).
   */
  findContactName?(jid: string): Promise<string | undefined>;
}

/** Módulo de permissões (implementado por permissions.ts, B4). */
export interface PermissionHandler {
  /**
   * Chamada quando OpenCode emite permission.asked; resolve com a decisão
   * humana ou "reject" no timeout. `chatJid` (opcional, Fase B) é o chat de
   * ORIGEM da sessão — o ciclo inteiro acontece lá; undefined → fallback ao
   * grupo. Parâmetro opcional para manter adapters/handlers antigos válidos.
   */
  onPermissionAsked(ev: PermissionEvent, chatJid?: string): Promise<PermissionDecision>;
  /** Chamada pelo bridge quando o dono manda mensagem que não é prompt comum (SIM/NÃO, "/..."). */
  onOwnerMessage(text: string): void;
  /**
   * Opcional: true quando há pergunta de permissão pendente. Enquanto pendente,
   * TODO texto do dono vai para onOwnerMessage (durante a pergunta tudo é
   * resposta potencial). Se ausente/false, o bridge roteia apenas decisões
   * (sim/não/nao, case-insensitive) e comandos "/". Divergência a repassar:
   * permissions.ts precisa implementar este método.
   */
  hasPending?(): boolean;
}

export type BridgeHandle = {
  stop(): Promise<void>;
  /**
   * /reload: recarrega a sessão do chat — roda NA CADEIA DA FILA de prompts,
   * ou seja, só executa depois dos prompts já enfileirados (que usam a sessão
   * antiga). O PRÓXIMO prompt cria sessão nova (ensureSession não acha o
   * mapping → createSession). Retorna a confirmação para o router de comandos.
   */
  reloadSession(chatJid: string): Promise<string>;
  /**
   * /reset: reinicia a sessão do chat (mesma mecânica do /reload — job na
   * cadeia da fila; ensureSession cria sessão nova no próximo prompt).
   * Owner-only; a guarda vive no router de comandos.
   */
  resetSession(chatJid: string): Promise<string>;
  /**
   * /reset GLOBAL (feat/reset-global-selfchat): derruba TODAS as sessões do
   * store (mesma mecânica do drop por chat — job na cadeia da fila de cada
   * chat). Retorna a contagem de sessões derrubadas com sucesso; falha
   * individual num drop NÃO derruba o lote (loga, desconta, segue).
   * Roteamento de agentes (chat_agents) é intocado — cada chat recria a
   * sessão com o agente atribuído/default no próximo prompt (ensureSession).
   */
  resetAllSessions(): Promise<number>;
  /**
   * Multi-agente: true quando o chat é o self-chat do bot (QUALQUER forma do
   * JID — botJids resolve no boot). Usado no wiring de /assign (recusa).
   */
  isSelfChatJid(chatJid: string): boolean;
  /** Agente efetivo do chat (roteamento M1: self-chat eduarda, resto store/default). */
  agentForChat(chatJid: string): string;
};

// ---- Helpers ----

/** Parte local de um JID (antes do @): "123@s.whatsapp.net" → "123". */
function jidUser(jid: string): string {
  return jid.split("@")[0] ?? "";
}

/**
 * Casa o remetente contra a lista de donos aceitando as duas formas do
 * contrato (número@s.whatsapp.net OU número@lid): igualdade exata de JID
 * ou mesma parte local (número/LID), independente do domínio.
 */
export function isOwner(senderJid: string, ownerJids: readonly string[]): boolean {
  const senderUser = jidUser(senderJid);
  return ownerJids.some((owner) => owner === senderJid || jidUser(owner) === senderUser);
}

// ---- Roteamento multi-chat (ciclo 2, passo A3) ----

/** Classificação do chat de origem de uma mensagem. */
export type ChatClass =
  | "grupo-alvo"      // chatJid === GROUP_JID (grupo "IA")
  | "self-chat"       // "message yourself": chat do próprio número do bot
  | "chat-registrado" // chat 1:1 ou grupo registrado no store (listChats)
  | "desconhecido";   // não-alvo, não-registrado → descartar com log

/**
 * Classifica o chat de origem. Sem `botJid` na config, multi-chat está
 * DESLIGADO (contrato do ciclo 2): self-chat nunca casa e `registered`
 * chega vazio → tudo que não é o grupo-alvo vira "desconhecido"
 * (comportamento atual preservado).
 */
export function classifyChat(
  chatJid: string,
  opts: { groupJid: string; botJid?: string; registered?: readonly string[] },
): ChatClass {
  if (chatJid === opts.groupJid) return "grupo-alvo";
  if (opts.botJid !== undefined && opts.botJid !== "" && isSelfChat(chatJid, opts.botJid)) {
    return "self-chat";
  }
  if (opts.registered?.includes(chatJid)) return "chat-registrado";
  return "desconhecido";
}

/**
 * Contexto passado ao router de comandos do dono (commands.handleCommand).
 * Shape compatível com src/commands.ts (CommandContext do dev B) — o gestor
 * pode injetar AdminCommands direto em startBridge.
 */
export type CommandContext = { chatJid: string; senderJid: string; isOwner: boolean };

/** Resultado do router de comandos (contrato do ciclo 2, passo B2). */
export type CommandResult = { handled: boolean; reply?: string };

/**
 * Serviço de mídia injetável (feat/media, A4). Pick de MediaService para o
 * bridge não acoplar ao WahaClient (mockável nos testes).
 */
export type MediaBridgeService = Pick<MediaService, "saveForPrompt" | "cleanup">;

/** Chat registrado no store (shape de store.listChats — ciclo 2). */
export type RegisteredChat = { chatJid: string; kind?: string; name?: string };

/** Junta parts de resposta: type "text" não-ignored, trim, ignorando vazias. */
export function extractReplyText(parts: readonly PromptPart[]): string {
  return parts
    .filter((p) => p.type === "text" && !p.ignored && typeof p.text === "string")
    .map((p) => (p.text ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function permissionActionFor(mode: PermissionMode): PermissionAction {
  switch (mode) {
    case "deny-all":
      return "deny";
    case "allow":
      return "allow";
    default:
      return "ask";
  }
}

const OPENCODE_ERROR_TEXT = "Error: failed to reach OpenCode.";


// ---- Dedupe WAHA (bug message + message.any) ----
//
// O WAHA entrega o MESMO payload duas vezes (evento `message` e `message.any`)
// quando ambos estão assinados em WHATSAPP_HOOK_EVENTS → todo prompt chegava
// duplicado ao OpenCode. Ponto escolhido: início do handleMessage (aqui), e não
// no adapter — assim a normalização por engine fica no adapter e o dedupe é
// único para qualquer fonte. Cache em memória, chave = chatJid + id + texto,
// TTL 5 min com purge simples (sem dependência nova).
const DEDUPE_TTL_MS = 5 * 60_000;

// Cache do auto-atendimento LID (feat/lid-autochat, decisão do gestor):
// resolução bem-sucedida vale 24h; falha vale 10 min (não martelar a WAHA).
const LID_RESOLVE_OK_TTL_MS = 24 * 60 * 60_000;
const LID_RESOLVE_FAIL_TTL_MS = 10 * 60_000;

export function dedupeKey(msg: InboundMessage): string {
  return `${msg.chatJid}\u0000${msg.id}\u0000${msg.text}`;
}

export class MessageDedupe {
  private readonly seen = new Map<string, number>();

  /** true se já visto dentro do TTL; registra na 1ª vez. */
  isDuplicate(msg: InboundMessage): boolean {
    const now = Date.now();
    for (const [k, t] of this.seen) {
      if (now - t > DEDUPE_TTL_MS) this.seen.delete(k);
    }
    const key = dedupeKey(msg);
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    return false;
  }

  /**
   * Esquece a mensagem (feat/lid-autochat): o re-processamento após criar o
   * chat do LID precisa ver a mensagem como "nova" — sem isso o dedupe
   * descartaria a própria mensagem que acabou de autorizar.
   */
  forget(msg: InboundMessage): void {
    this.seen.delete(dedupeKey(msg));
  }
}

// ---- Bridge ----

export function startBridge(deps: {
  config: Config;
  store: BridgeStore;
  adapter: ChannelAdapter;
  opencode: OpenCodeClient;
  permissions?: PermissionHandler;
  commands?: { handleCommand(text: string, ctx: CommandContext): Promise<CommandResult> };
  /**
   * Serviço de mídia (feat/media, A4). Implementação real: MediaService
   * (src/media.ts, WahaClient + MEDIA_TMP_DIR). Ausente → mídia recebida
   * vira mensagem "suporte não habilitado" (nunca silêncio).
   */
  media?: MediaBridgeService;
  /** Instância de SentIds (src/sent-ids.ts): `isEcho` classifica o eco no
   *  webhook; `record` é chamado pelo bridge nos ids retornados por cada
   *  sendMessage (resposta, pergunta de permissão, avisos). Ausente = sem
   *  anti-eco por id (classificação cai no fallback chatJid==self-chat). */
  sentIds?: SentIds;
  /**
   * Log de mensagens (rag-historico, W5/W6): grava TODA inbound/outbound no
   * store (tabela messages) e empurra ao history (HISTORY_URL). Ausente =
   * comportamento anterior (sem log) — nunca acopla o bridge ao serviço.
   */
  messageLog?: MessageLogger;
  logger?: Logger;
}): BridgeHandle {
  const { config, store, adapter, opencode, permissions, commands, sentIds, messageLog, logger } = deps;
  const media = deps.media;
  const groupJid = config.groupJid;
  const ownerJids = config.ownerJids;

  /**
   * Lista de donos EFETIVA (fix chat-silencioso-owner-lid): o store é a fonte
   * da verdade — /add-owner grava lá e o bridge precisa ENXERGAR na hora
   * (antes só config.ownerJids era lido e owners adicionados por comando não
   * tinham efeito). Fallback defensivo para a env: o seed do construtor copia
   * OWNER_JIDS na 1ª execução, então store vazio só ocorre em teste/injeção
   * manual — nesse caso a env preserva o comportamento anterior.
   */
  const ownerList = (): string[] => {
    const owners = store.listOwners();
    return owners.length > 0 ? owners : ownerJids;
  };

  // GROUP_JID pode chegar vazio/placeholder quando o resolvedor de
  // GROUP_NAME→JID (waha-client/boot, outro dev) ainda não rodou.
  // Nesse caso o bridge NÃO processa nada — só loga o erro claro.
  function groupResolved(): boolean {
    return groupJid.length > 0 && !/REPLACE_WITH/i.test(groupJid);
  }

  // CONTRATO-CONSUMIDOR (gestor integra no merge): `botJid` é campo NOVO da
  // config (env BOT_JID, ciclo 2 — dono: src/config.ts). Ausente = multi-chat
  // DESLIGADO = comportamento atual (só o grupo "IA").
  const botJid: string | undefined = (config as Partial<Record<"botJid", string>>).botJid;
  const multiChat = botJid !== undefined && botJid !== "";

  // Conjunto de JIDs do bot por USER-PART (fix E2E G2): BOT_JID do env +
  // user-part de me.id e me.lid da sessão WAHA. O auto-chat real chega como
  // @lid com número DIFERENTE do @c.us — casar só BOT_JID descartava TODA
  // mensagem do dono como "eco (fromMe)" antes do router.
  const botJids = new Set<string>();
  if (multiChat && botJid) botJids.add(botJid);
  let meResolved = false;
  let meWarned = false;
  async function resolveBotJids(): Promise<void> {
    if (!multiChat || meResolved) return;
    const getMe = adapter.getSessionMe;
    if (getMe === undefined) return;
    try {
      const me = await getMe.call(adapter);
      for (const jid of [me?.id, me?.lid]) {
        const user = typeof jid === "string" ? jid.split("@")[0] : "";
        if (user) botJids.add(user);
      }
      meResolved = true;
      logger?.info(
        { botJids: [...botJids] },
        "self-chat do bot resolvido via me da sessão WAHA (c.us + lid)",
      );
    } catch (err) {
      // Degradação graciosa: segue com o BOT_JID do env; retry na 1ª inbound.
      if (!meWarned) {
        meWarned = true;
        logger?.warn(
          { err },
          "falha ao resolver me da sessão WAHA — self-chat casa só o BOT_JID do env (auto-chat @lid pode não casar; nova tentativa na próxima mensagem)",
        );
      }
    }
  }
  void resolveBotJids();
  // store.listChats() já existe (ciclo 2, commit "store de owners e chats"),
  // mas a leitura continua defensiva para não acoplar o bridge ao store novo
  // em ambientes com store antigo.

  // Boot do auto-chat (feat/auto-chat-modes): o grupo-alvo legado (GROUP_JID,
  // grupo "IA") PRECISA estar registrado com access 'full' — sem isso, no
  // modo restrito o router o descartaria ("nao-autorizada") e o comportamento
  // legado quebraria. Idempotente: só registra quando não há access (novo
  // registro herda 'full' = dono conversa livre + PERMISSION_MODE, como hoje).
  function ensureLegacyGroupAccess(): void {
    if (!groupResolved()) return;
    if (store.getChatAccess(groupJid) !== undefined) return;
    store.addGroup(groupJid, config.groupName);
    store.setChatAccess(groupJid, "full");
    logger?.info({ groupJid }, "grupo-alvo legado registrado com access 'full'");
  }
  ensureLegacyGroupAccess();

  // Fila de execução POR CHAT: chats diferentes rodam em paralelo; dentro do
  // mesmo chat a ordem dos prompts é preservada (perf/fila-por-chat).
  const queues = new Map<string, Promise<void>>();

  /**
   * Encadeia `job` na cauda da fila do chat e devolve a promise do job
   * (erros propagam para o chamador). A entrada concluída é removida do Map
   * quando é a cauda corrente — sem vazamento de memória.
   */
  function enqueue<T>(chatJid: string, job: () => Promise<T>): Promise<T> {
    const tail = queues.get(chatJid) ?? Promise.resolve();
    const run = tail.then(job);
    const settled = run.then(
      () => {},
      () => {},
    );
    queues.set(chatJid, settled);
    void settled.then(() => {
      if (queues.get(chatJid) === settled) queues.delete(chatJid);
    });
    return run;
  }

  // Dedupe de entrega dupla do WAHA (message + message.any).
  const dedupe = new MessageDedupe();

  // Sem injeção: instância vazia (isEcho sempre false → fallback
  // chatJid==self-chat no classificador).
  const sentIdsCache = sentIds ?? new SentIds();

  /**
   * ÚNICO caminho de saída do bridge: envia pelo adapter e registra os ids
   * retornados no cache de enviados (anti-eco por id, ciclo 2). Fake/adapter
   * antigo sem retorno → nada a gravar (fallback chatJid==self-chat).
   */
  async function sendTo(
    chatJid: string,
    text: string,
    opts: { sessionId?: string } = {},
  ): Promise<void> {
    // Ponto único do prefixo anti-eco: toda saída do bridge leva o marcador
    // DO AGENTE do chat de destino (multi-agente, fonte única = roteamento M1).
    const marked = withResponseMarker(
      text,
      responseMarkerFor(resolveAgentForChat(chatJid, { store, botJids: [...botJids] })),
    );
    const result: SendResult | void = await adapter.sendMessage(chatJid, marked);
    // Fallback por texto: grava SEMPRE (mesmo sem id no retorno do adapter).
    // Grava o texto marcado e o corpo original: cobre eco com prefixo
    // alterado/atribuição errada mas texto idêntico ao enviado.
    sentIdsCache.recordText(marked);
    if (marked !== text) sentIdsCache.recordText(text);
    if (result && typeof result === "object") {
      for (const id of result.ids ?? (result.id !== undefined ? [result.id] : [])) {
        sentIdsCache.record(id);
      }
    }
    // Log de outbound (W5/W6): PONTO ÚNICO de saída do bridge — toda resposta
    // (prompt, pergunta de permissão, comando, fallback) passa aqui.
    messageLog?.logOutbound({ chatJid, text, ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}) });
  }

  // Rate limit: janela fixa por minuto do relógio.
  let windowMinute = -1;
  let windowCount = 0;
  let warnedMinute = -1;

  function underRateLimit(): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== windowMinute) {
      windowMinute = minute;
      windowCount = 0;
    }
    if (windowCount >= config.rateLimitPerMin) {
      if (warnedMinute !== minute) {
        warnedMinute = minute;
        void sendTo(groupJid, `Rate limit: ${config.rateLimitPerMin} msgs/min. Excedentes ignorados.`)
          .catch((err) => logger?.warn({ err }, "falha ao enviar aviso de rate limit"));
      }
      return false;
    }
    windowCount += 1;
    return true;
  }

  /** Sessão POR CHAT de origem (sessions são keyed por chat_jid): grupo, self-chat e chats registrados têm sessão própria, com o MESMO permissionAction. */
  function ensureSession(chatJid: string): Promise<string> {
    const existing = store.getSession(chatJid);
    if (existing) {
      // Sessão reusada do store (restart do bridge): registrar como própria
      // no cliente, senão o filtro do stream SSE descarta TODO
      // permission.asked dessa sessão → pergunta nunca chega ao grupo.
      opencode.markOwnSession?.(existing.sessionId);
      return Promise.resolve(existing.sessionId);
    }
    // Nível de acesso do chat (feat/auto-chat-modes): access 'chat' = sessão
    // com permissionAction "deny" FIXO — nada pergunta no WhatsApp. access
    // 'full' (ou chat sem registro, ex.: self-chat/grupo-alvo legado) =
    // action derivado de PERMISSION_MODE (fluxo atual). IMPORTANTE: sessão
    // REUSADA do store (existing) é IMUNE — o action é definido só na
    // criação; trocar o nível do chat exige /reload (recria a sessão).
    const access = store.getChatAccess(chatJid);
    const opts: { permissionAction: PermissionAction; directory?: string; agent?: string } = {
      permissionAction: access === "chat" ? "deny" : permissionActionFor(config.permissionMode),
    };
    if (config.opencodeDirectory !== undefined) opts.directory = config.opencodeDirectory;
    // Multi-agente (feat/multiagente-padme): agente resolvido do CHAT (M1 —
    // resolveAgentForChat cobre self-chat do dono → eduarda fixo).
    opts.agent = resolveAgentForChat(chatJid, { store, botJids: [...botJids] });
    return opencode.createSession(opts)
      .then((created) => {
        store.upsertSession(chatJid, created.sessionID);
        return created.sessionID;
      });
  }

  const EMPTY_REPLY_TEXT = "OpenCode respondeu sem conteúdo de texto — verifique os logs do bridge.";
  // Fix 2026-12-30 (pai termina idle antes do filho): aviso de processamento
  // com subagente quando o prompt do PAI resolve vazio mas há execução ativa
  // na árvore; timer de 15s como aviso único por ciclo de prompt lento. O
  // EMPTY_REPLY_TEXT fica reservado para vazio REAL sem descendentes ativos.
  const SUBAGENT_NOTICE_TEXT = "⏳ Processando com subagente, te retorno em seguida.";
  const STILL_PROCESSING_TEXT = "⏳ Ainda processando, te retorno em seguida.";
  const PROCESSING_NOTICE_MS = 15_000;

  // ---- Prefixo de interlocutor (feat/prompt-interlocutor) ----
  //
  // O prompt da sessão precisa dizer com QUEM o agente está falando (caso
  // real: agente chamou a Eduarda de "Vicente"). Enriquecimento por PROMPT
  // (sem sessão nova, sem API de session), lido do store NA HORA do envio.
  //
  // Prioridade do nome (T3): 1) store (getChatName); 2) pushname da WAHA
  // (adapter.findContactName — reutilizado, cache TTL CURTO); 3) nenhum →
  // instrução neutra EXPLÍCITA (o agente não herda o nome do dono por
  // default). Grupos (@g.us) e self-chat do dono NUNCA recebem instrução
  // (exclusões do T2 vencem — não inventar nome pro dono).
  // Fix 2026-12-30 (caso ses_d3b17ff34ffe: histórico vencido chamava a
  // interlocutora de "Vicente"): diretiva IMPERATIVA e inequívoca, cobrindo
  // explicitamente o cenário de histórico desatualizado. Redação neutra em
  // gênero (não sabemos o gênero do contato). Decisão do gestor: permanece
  // como prefixo POR MENSAGEM (recência em cada turno); /reset zera o
  // histórico vencido.
  const INTERLOCUTOR_PREFIX = (nome: string): string =>
    `[IDENTIDADE DO INTERLOCUTOR: o nome do interlocutor é "${nome}". Trate-o sempre como "${nome}" e use esse nome ao se dirigir a ele. NÃO use nenhum outro nome — nem "Vicente", nem o nome do dono — mesmo que mensagens anteriores desta conversa usem outro nome: o histórico anterior pode estar desatualizado.]\n\n`;
  const INTERLOCUTOR_NEUTRAL_PREFIX =
    "[IDENTIDADE DO INTERLOCUTOR: é um contato anônimo — o nome não foi informado. Trate-o sem nome e NÃO assuma que é o dono (Vicente), mesmo que mensagens anteriores sugiram isso: o histórico anterior pode estar desatualizado.]\n\n";
  /** TTL curto do cache de pushname (nunca infinito; nome novo aparece em ≤5min). */
  const CONTACT_NAME_CACHE_TTL_MS = 5 * 60 * 1000;
  const contactNameCache = new Map<string, { name: string | undefined; at: number }>();

  async function interlocutorPrefixFor(chatJid: string): Promise<string> {
    if (chatJid.endsWith("@g.us")) return ""; // grupos: nunca prefixo (T2.3)
    if (multiChat && isSelfChatAny(chatJid, [...botJids])) return ""; // owner/self-chat: nunca (T2.5)
    const registered = store.getChatName(chatJid);
    if (registered !== undefined) return INTERLOCUTOR_PREFIX(registered);
    // Fallback T3: pushname da WAHA, com cache TTL curto (não busca para
    // chats que já têm nome no store). Erro de rede → degrada a neutro,
    // NUNCA derruba o envio do prompt.
    const cached = contactNameCache.get(chatJid);
    if (cached !== undefined && Date.now() - cached.at < CONTACT_NAME_CACHE_TTL_MS) {
      return cached.name !== undefined ? INTERLOCUTOR_PREFIX(cached.name) : INTERLOCUTOR_NEUTRAL_PREFIX;
    }
    let name: string | undefined;
    try {
      name = await adapter.findContactName?.(chatJid);
    } catch (err) {
      logger?.warn({ err, chatJid }, "falha ao buscar nome do contato na WAHA (prompt segue com instrução neutra)");
      name = undefined;
    }
    contactNameCache.set(chatJid, { name, at: Date.now() });
    return name !== undefined ? INTERLOCUTOR_PREFIX(name) : INTERLOCUTOR_NEUTRAL_PREFIX;
  }

  /**
   * Contexto de reply (feat/quoted-context-reply): prefixo textual do prompt
   * quando a mensagem do dono é RESPOSTA a outra mensagem. A mídia citada
   * NUNCA é baixada — vai só como indicação textual. Aplicado aos caminhos
   * text E media (sempre presente no prompt da sessão OpenCode).
   */
  function quotedPromptPrefix(quoted: NonNullable<InboundMessage["quoted"]>): string {
    const who = quoted.senderJid !== undefined && quoted.senderJid !== "" ? quoted.senderJid : "desconhecido";
    const body =
      quoted.text !== "" ? `"${quoted.text}"` : "(mensagem citada indisponível ou sem texto)";
    const media = quoted.hasMedia
      ? ` [a mensagem citada continha mídia${quoted.mediaMimetype !== undefined ? `: ${quoted.mediaMimetype}` : ""}]`
      : "";
    return `[Respondendo à mensagem de ${who}: ${body}]${media}\n\n`;
  }

  /** Prompt pronto para a fila: só texto OU texto + anexo de mídia. */
  type PreparedPrompt =
    | { kind: "text"; text: string }
    | { kind: "media"; attachment: MediaAttachment; promptText: string };

  /**
   * Mídia (feat/media, A4/A5): prepara o prompt ANTES de enfileirar. A mídia
   * chega aqui só DEPOIS das regras de permissão/chat (nunca pula
   * GroupPermissionHandler/PERMISSION_MODE). Retorno discriminado:
   * - {kind:"text"}  → prompt só texto (comportamento pré-mídia);
   * - {kind:"media"} → prompt com addendum de anexo (timeout maior);
   * - null           → fallback já enviado ao chat, NÃO enfileira prompt.
   * Falha tipada → fallback com mensagem clara (nunca silêncio).
   */
  async function prepareMedia(msg: InboundMessage): Promise<PreparedPrompt | null> {
    // Ordem do prompt: interlocutor → quoted-context → mensagem (T2.1).
    const interlocutorPrefix = await interlocutorPrefixFor(msg.chatJid);
    const quotedPrefix = msg.quoted !== undefined ? quotedPromptPrefix(msg.quoted) : "";
    if (msg.media === undefined) return { kind: "text", text: interlocutorPrefix + quotedPrefix + msg.text };
    if (media === undefined) {
      logger?.warn({ chatJid: msg.chatJid, id: msg.id }, "mídia recebida sem serviço de mídia configurado");
      await sendTo(msg.chatJid, mediaFallbackMessage("disabled"));
      return null;
    }
    try {
      const attachment = await media.saveForPrompt(msg);
      logger?.info(
        { chatJid: msg.chatJid, id: msg.id, path: attachment.path, frames: attachment.frames?.length ?? 0 },
        "mídia salva para prompt",
      );
      return {
        kind: "media",
        attachment,
        promptText: interlocutorPrefix + quotedPrefix + msg.text + mediaPromptAddendum(attachment),
      };
    } catch (err) {
      if (err instanceof MediaTooLargeError) {
        logger?.warn({ err, chatJid: msg.chatJid }, "mídia excede limite de tamanho");
        await sendTo(msg.chatJid, mediaFallbackMessage("large", config.mediaMaxMb + " MB"));
      } else if (err instanceof MediaUnsupportedError) {
        logger?.warn({ err, chatJid: msg.chatJid }, "mídia com tipo não suportado");
        await sendTo(msg.chatJid, mediaFallbackMessage("unsupported", err.mimetype));
      } else if (err instanceof Error && err.message.includes("ffmpeg")) {
        logger?.warn({ err, chatJid: msg.chatJid }, "falha na extração de frames de vídeo");
        await sendTo(msg.chatJid, mediaFallbackMessage("video", err.message.slice(0, 120)));
      } else {
        logger?.warn({ err, chatJid: msg.chatJid }, "falha ao baixar mídia");
        await sendTo(msg.chatJid, mediaFallbackMessage("download"));
      }
      return null;
    }
  }

  /** Enfileira o prompt já preparado (só texto nunca ganha timeout de mídia). */
  function enqueuePreparedPrompt(prepared: PreparedPrompt, chatJid: string): void {
    // Narrowing fora dos closures (o .then/.finally não estreitam a união).
    const promptText = prepared.kind === "media" ? prepared.promptText : prepared.text;
    const hasAttachment = prepared.kind === "media";
    const attachment = hasAttachment ? prepared.attachment : null;
    const promptTimeoutMs = prepared.kind === "media" ? config.promptMediaTimeoutMs : undefined;
    // Aviso único de processamento (fix 2026-12-30): timer por ciclo,
    // iniciado quando o prompt parte; cancelado no settle — resposta tardia
    // segue normalmente. Latência do ciclo (perf/fila-por-chat): do
    // enfileiramento até o envio (queueMs = espera na fila do chat).
    let clearProcessingNotice: () => void = () => {};
    const enqueuedAt = Date.now();
    const LATENCY_WARN_MS = 15_000;
    let promptStartedAt = enqueuedAt;
    let promptMs = 0;
    let sessionIDAtual: string | undefined;
    void enqueue(chatJid, () => {
      promptStartedAt = Date.now();
      return ensureSession(chatJid).then((sessionID) => {
        const noticeTimer = setTimeout(() => {
          logger?.info({ chatJid, sessionID }, "aviso único de processamento (>15s sem resposta)");
          void sendTo(chatJid, STILL_PROCESSING_TEXT).catch((err: unknown) => {
            logger?.warn({ err, chatJid }, "falha ao enviar aviso de processamento");
          });
        }, PROCESSING_NOTICE_MS);
        clearProcessingNotice = () => clearTimeout(noticeTimer);
        return opencode
          .prompt(
            sessionID,
            [{ type: "text", text: promptText }],
            promptTimeoutMs !== undefined ? { timeoutMs: promptTimeoutMs } : undefined,
          )
          .then((parts) => {
            promptMs = Date.now() - promptStartedAt;
            sessionIDAtual = sessionID;
            return { sessionID, parts };
          });
      });
    })      .finally(() => {
        // Limpeza (A6): após o ciclo (resposta, timeout ou erro), apaga o
        // arquivo/frames do tmp — guard do MediaService impede path traversal.
        if (attachment !== null) media?.cleanup(MediaService.pathsOf(attachment));
        clearProcessingNotice();
      })
      .then(({ sessionID, parts }) => {
        const reply = extractReplyText(parts);
        if (reply) {
          // Anti-eco de resposta: volta ao chat DE ORIGEM (grupo, self-chat
          // ou chat registrado — ciclo 2).
          return sendTo(chatJid, reply, { sessionId: sessionID })
            .then(() => {
              logger?.info({ chatJid, bytes: reply.length }, "resposta enviada ao chat");
            })
            .catch((err: unknown) => {
              // Relança para o catch abaixo enviar o texto de erro ao chat.
              logger?.warn({ err, chatJid }, "falha ao enviar resposta ao chat");
              throw err;
            });
        }
        // Vazio com SUBAGENTE ativo na árvore (fix 2026-12-30): o ciclo do
        // PAI resolve sem texto porque a resposta vem do FILHO depois — não
        // é vazio real. Avisa e a entrega tardia chega via onIdleReply.
        if (opencode.hasActiveDescendants?.(sessionID)) {
          logger?.info(
            { sessionID, chatJid },
            "prompt resolveu vazio com subagente ativo — aviso de processamento (entrega tardia via onIdleReply)",
          );
          return sendTo(chatJid, SUBAGENT_NOTICE_TEXT).catch((err: unknown) => {
            logger?.warn({ err, chatJid }, "falha ao enviar aviso de subagente");
          });
        }
        // Pior caso era silêncio total — agora avisa (E2E real 2026-12).
        // Vazio REAL (sem descendentes ativos): fallback de sempre.
        logger?.warn(
          {
            sessionID,
            partsRecebidas: parts.length,
            chatJid,
            // Permissão órfã pós-restart trava a sessão em busy (caso real
            // 2026-12-18, per_28781b68…). Cleanup automático é open item do
            // gestor — por enquanto só a dica de diagnóstico.
            hint: `cheque pendências: GET /api/session/${sessionID}/permission`,
          },
          "OpenCode respondeu sem conteúdo de texto",
        );
        return sendTo(chatJid, EMPTY_REPLY_TEXT).catch((err: unknown) => {
          logger?.warn({ err, chatJid: groupJid }, "falha ao enviar fallback de resposta vazia");
        });
      })
      .then(() => {
        const totalMs = Date.now() - enqueuedAt;
        const payload = {
          chatJid,
          sessionID: sessionIDAtual,
          totalMs,
          promptMs,
          queueMs: promptStartedAt - enqueuedAt,
        };
        if (totalMs >= LATENCY_WARN_MS) {
          logger?.warn(payload, "latência do ciclo prompt→resposta");
        } else {
          logger?.info(payload, "latência do ciclo prompt→resposta");
        }
      })
      .catch((err: unknown) => {
        clearProcessingNotice();
        logger?.error({ err }, "falha no ciclo prompt→resposta");
        return sendTo(chatJid, OPENCODE_ERROR_TEXT).catch(() => {});
      });
  }

  /**
   * Ponte para o classificador de sent-ids.ts (fonte única, sem duplicar):
   * null = não é fromMe; "from-me-other" (fromMe fora do self-chat — ex.:
   * bot falando em grupo) vira ECO, preservando o anti-eco atual.
   */
  function classifyFromMeMessage(
    msg: InboundMessage,
    cache: SentIds,
  ): "eco" | "self-chat-owner" | null {
    if (!msg.fromMe) return null;
    if (!multiChat) return "eco"; // multi-chat desligado: anti-eco atual
    const cls: SentFromMeClass = classifyFromMeSentIds({
      fromMe: true,
      chatJid: msg.chatJid,
      id: msg.id,
      text: msg.text,
      botJids: [...botJids],
      sentIds: cache,
    });
    // AUTO-CHAT NUNCA É ECO (fix E2E G2): self-chat (qualquer forma do JID
    // do bot) com fromMe é o DONO digitando; degradação: se o me ainda não
    // resolveu, o anti-eco legado devolve "eco" e a msg é descartada.
    return cls === "self-chat-owner" ? "self-chat-owner" : "eco";
  }

  /**
   * Aprendizado preguiçoso LID→PN (fix /add-chat LID): quando chega inbound de
   * um chat @lid ainda não registrado, o payload WAHA/Baileys pode trazer o
   * PN alternativo (`chatJidAlt`). Se esse PN já está registrado como chat,
   * registra o LID como alias do mesmo contato (mesmo nome/access) — a
   * mensagem passa a ser admitida pelo router. Cobre contatos que não
   * compartilham grupo com o bot (onde a varredura de /groups do /add-chat
   * não os encontra): decisão = grupos no cadastro + aprendizado no 1º contato.
   */
  function learnLidAlias(msg: InboundMessage): void {
    if (!multiChat) return;
    const alt = msg.chatJidAlt;
    if (!alt || !msg.chatJid.endsWith("@lid") || alt.endsWith("@lid")) return;
    if (store.getChatAccess(msg.chatJid) !== undefined) return;
    const stripDevice = (jid: string): string => jid.replace(/:\d+(?=@)/, "");
    const altUser = stripDevice(alt).split("@")[0] ?? "";
    if (!altUser) return;
    const chats = store.listAuthorizedChats();
    const existing = chats.find(
      (c) =>
        c.kind === "chat" &&
        !c.chatJid.endsWith("@lid") &&
        !c.chatJid.endsWith("@g.us") &&
        (stripDevice(c.chatJid).split("@")[0] ?? "") === altUser,
    );
    if (!existing) return;
    const personaKey = store.getChatPersonaKey(existing.chatJid) ?? altUser;
    // S6 (feat/lid-autochat): novo registro nasce SEMPRE 'chat' (sem execução),
    // mesmo que o PN já registrado seja 'full' — promoção é /chat allow.
    const inserted = store.addChatAlias(msg.chatJid, existing.name, "chat", personaKey);
    if (inserted) {
      logger?.info(
        { chatJid: msg.chatJid, chatJidAlt: alt, name: existing.name, access: "chat" },
        "LID aprendido a partir do PN registrado (alias do mesmo contato)",
      );
    }
  }

  // ---- Auto-atendimento LID (feat/lid-autochat) ----
  // Cache em memória: LID resolvido com sucesso (TTL 24h) e falha de
  // resolução (TTL 10 min — não martelar a WAHA). Constantes no topo do
  // arquivo (LID_RESOLVE_*_TTL_MS).
  const lidResolvedPn = new Map<string, { pn: string; expires: number }>();
  const lidResolveFailedAt = new Map<string, number>();

  /** Parte local de um JID sem device, só dígitos ("222:33@lid" → "222"). */
  function lidUserDigits(jid: string): string {
    return jid.split("@")[0]?.split(":")[0]?.replace(/\D/g, "") ?? "";
  }

  /**
   * Resolução GRÁTIS (S2/learnLidAlt): remoteJidAlt do payload apontando para
   * o MESMO remetente do chat (user parts iguais, alt fora de @lid) é o PN.
   */
  function pnFromPayload(msg: InboundMessage): string | undefined {
    const alt = msg.chatJidAlt;
    if (!alt || alt.toLowerCase().endsWith("@lid")) return undefined;
    const chatUser = msg.chatJid.split("@")[0]?.split(":")[0] ?? "";
    const senderUser = msg.senderJid
      ? msg.senderJid.split("@")[0]?.split(":")[0] ?? ""
      : chatUser;
    if (chatUser === "" || senderUser !== chatUser) return undefined;
    const digits = lidUserDigits(alt);
    return digits !== "" ? digits : undefined;
  }

  /**
   * Chegada de mensagem não-autorizada com chatJid *@lid (feat/lid-autochat,
   * comportamento aprovado). Três caminhos EXCLUSIVOS:
   *   1. PN resolvido e autorizado → chat do LID criado automaticamente e
   *      mensagem RE-PROCESSADA (nas próximas, autorizado direto);
   *   2. PN resolvido e NÃO autorizado → blacklist PERSISTENTE (anti-spam;
   *      futuras mensagens descartadas de forma barata);
   *   3. Resolução FALHOU (undefined/erro) → descarte com log sugerindo
   *      /add-chat manual — NUNCA blacklist sem resolução.
   */
  async function handleUnauthorizedLid(msg: InboundMessage): Promise<void> {
    const lid = msg.chatJid;
    if (!multiChat || !lid.toLowerCase().endsWith("@lid")) return;

    // Caminho 2 (barato): já na blacklist → descarte imediato, sem verificação.
    if (store.isBlacklisted(lid)) {
      logger?.info(
        { chatJid: lid },
        "LID em blacklist — descartado (anti-spam, sem nova verificação)",
      );
      return;
    }

    const now = Date.now();
    let pn: string | undefined;
    const cached = lidResolvedPn.get(lid);
    const failedAt = lidResolveFailedAt.get(lid);
    if (cached !== undefined && cached.expires > now) {
      pn = cached.pn;
    } else if (failedAt !== undefined && now - failedAt < LID_RESOLVE_FAIL_TTL_MS) {
      // Cache de falha fresco: não martela a WAHA.
      logger?.info(
        { chatJid: lid },
        "mensagem descartada: resolução LID→PN falhou há pouco (cache de falha, retry após TTL)",
      );
      return;
    } else {
      try {
        pn = pnFromPayload(msg) ?? (await adapter.findPhoneByLid?.(lid));
      } catch (err) {
        logger?.warn({ err, chatJid: lid }, "erro ao resolver LID→PN na WAHA (tratado como falha)");
        pn = undefined;
      }
    }

    if (!pn) {
      // Caminho 3: falha NUNCA blacklistea — só descarta e sugere o manual.
      lidResolveFailedAt.set(lid, now);
      logger?.warn(
        { chatJid: lid, senderJid: msg.senderJid },
        "resolução LID→PN falhou — mensagem descartada; se for um contato legítimo, registre manualmente com /add-chat <lid>",
      );
      return;
    }
    lidResolvedPn.set(lid, { pn, expires: now + LID_RESOLVE_OK_TTL_MS });
    lidResolveFailedAt.delete(lid);

    const stripDevice = (jid: string): string => jid.replace(/:\d+(?=@)/, "");
    const existing = store
      .listAuthorizedChats()
      .find(
        (c) =>
          c.kind === "chat" &&
          !c.chatJid.endsWith("@lid") &&
          !c.chatJid.endsWith("@g.us") &&
          (stripDevice(c.chatJid).split("@")[0] ?? "") === pn,
      );
    if (existing === undefined) {
      // Caminho 2: resolução VEIO e o PN não é autorizado → blacklist persistente.
      let name: string | undefined;
      try {
        name = await adapter.findContactName?.(lid);
      } catch {
        name = undefined; // nunca falha o fluxo por causa do nome
      }
      store.blacklistLid(lid, name);
      logger?.info(
        { chatJid: lid, pn, name },
        "LID em blacklist — descartado (PN não autorizado)",
      );
      return;
    }

    // Caminho 1: cria o chat do LID e RE-PROCESSA a mensagem (o dedupe precisa
    // esquecê-la, senão o re-processamento é descartado como duplicada).
    const personaKey = store.getChatPersonaKey(existing.chatJid) ?? pn;
    // S6: chat do LID nasce SEMPRE com access 'chat' (sem execução), mesmo que
    // o chat do PN seja 'full' — promoção é decisão EXPLÍCITA (/chat allow).
    store.addChatAlias(lid, existing.name, "chat", personaKey);
    logger?.info(
      { chatJid: lid, pn, name: existing.name, access: "chat" },
      "LID resolvido e chat criado (auto-atendimento)",
    );
    dedupe.forget(msg);
    handleMessage(msg);
  }

  /**
   * Aprendizado de alias LID de DONO (fix chat-silencioso-owner-lid): o dono
   * no chat 1:1 dele com o bot chega com senderJid *@lid cuja user-part
   * DIFERE do PN em OWNER_JIDS — isOwner não casa e o dono vira chat-only
   * (comando "/" descartado em silêncio, bug real de 2026-12-30). Aqui, na
   * 1ª mensagem (ANTES do routeDecision), resolvemos o PN do LID de graça
   * (remoteJidAlt → cache lidResolvedPn) e, se casar com um dono conhecido,
   * registramos o LID como alias no store (owners é lista de JIDs — modelo
   * já usado pelo isOwner). SEM varredura WAHA nem cache de falha: dono não
   * deve custar sweep; se não der para resolver grátis, o alias é aprendido
   * numa mensagem posterior que traga chatJidAlt (divergência documentada).
   */
  function learnOwnerLid(msg: InboundMessage): void {
    if (!multiChat) return;
    const stripDevice = (jid: string): string => jid.replace(/:\d+(?=@)/, "");
    const userOf = (jid: string): string => stripDevice(jid).split("@")[0] ?? "";
    // Candidatos: remetente e, em chat 1:1 @lid, o próprio chat (NUNCA @g.us).
    const candidates = [msg.senderJid];
    if (msg.chatJid.toLowerCase().endsWith("@lid")) candidates.push(msg.chatJid);
    const owners = ownerList();
    const isOwnerUser = (jid: string | undefined): boolean => {
      if (!jid) return false;
      const user = userOf(jid);
      return user !== "" && owners.some((o) => userOf(o) === user);
    };
    for (const lid of candidates) {
      if (!lid || !lid.toLowerCase().endsWith("@lid")) continue;
      // Já coberto (por user-part — mesmo critério do isOwner): nada a fazer,
      // evita duplicar PN↔LID no store.
      if (isOwnerUser(lid)) continue;
      // Resolução GRÁTIS: remoteJidAlt do payload, senão cache de sucesso
      // (24h). Sem findPhoneByLid (sweep) nem cache de falha aqui.
      const now = Date.now();
      const cached = lidResolvedPn.get(lid);
      const pn = pnFromPayload(msg) ?? (cached !== undefined && cached.expires > now ? cached.pn : undefined);
      if (pn === undefined) continue;
      if (!owners.some((o) => userOf(o) === pn)) continue;
      store.addOwner(lid);
      logger?.info({ lidJid: lid, pn }, "alias LID de owner aprendido");
      owners.push(lid); // mesmo process() não re-adiciona (defensivo)
    }
  }

  function handleMessage(msg: InboundMessage, retryAfterResolve = false): void {
    // 0. Resolução do me pendente (boot com WAHA offline): tenta DE NOVO e
    // re-processa esta mensagem após a resolução — sem isso a 1ª mensagem do
    // auto-chat @lid pós-boot seria descartada como eco. ANTES do dedupe:
    // o re-processamento precisa ver a mensagem como "nova" (a 1ª passada
    // não a registra). Dedupe continua protegendo reentrega dupla do WAHA.
    if (!retryAfterResolve && multiChat && !meResolved && adapter.getSessionMe !== undefined) {
      void resolveBotJids()
        .then(() => handleMessage(msg, true))
        .catch(() => {});
      return;
    }
    // 1. Dedupe: WAHA re-entrega o mesmo payload em `message` E `message.any`.
    if (dedupe.isDuplicate(msg)) {
      logger?.info({ chatJid: msg.chatJid, id: msg.id }, "mensagem descartada: duplicada (dedupe)");
      return;
    }
    if (!groupResolved()) {
      logger?.error(
        `Grupo '${config.groupName}' não resolvido — crie o grupo no WhatsApp e adicione o número da sessão do bot (session ${config.wahaSession}) antes de iniciar o bridge.`,
      );
      return;
    }

    // 1. Anti-eco por prefixo (multi-agente): fromMe que começa com QUALQUER
    //    marker válido de agente (*Padmé :*, *Eduarda :*, derivados do mapa)
    //    é eco — independente do agente do chat. fromMe é a condição PRIMÁRIA:
    //    contato real com texto parecido NUNCA é descartado aqui (cai no
    //    router como contexto/prompt normal). Em grupo, bot falando já vira
    //    eco pelo classify "from-me-other" — comportamento preservado.
    if (msg.fromMe && matchesAnyResponseMarker(msg.text)) {
      logger?.info({ chatJid: msg.chatJid, id: msg.id }, "mensagem descartada: eco (prefixo de agente)");
      return;
    }

    // 1b. Anti-eco (ciclo 2): eco do próprio bot é descartado em QUALQUER chat;
    //     no self-chat, fromMe SEM id no cache de enviados é o DONO digitando
    //     ("message yourself") — segue como dono.
    const fromMeClass = classifyFromMeMessage(msg, sentIdsCache);
    if (fromMeClass === "eco") {
      logger?.info({ chatJid: msg.chatJid, id: msg.id }, "mensagem descartada: eco (fromMe)");
      return;
    }

    // Remetente EFETIVO (fix payload real WAHA em 1:1, journalctl 2026-12-30
    // 15:30: `"senderJid":""`): em chat 1:1 o webhook NÃO traz `participant`,
    // então senderJid chega VAZIO — isOwner("") nunca casa e o dono era
    // tratado como chat-only ("comando descartado" em silêncio). Em 1:1 o
    // remetente É o próprio chat; em grupo o participant sempre presente não
    // muda nada (e um @g.us nunca casa com user-part de owner JID).
    const sender = msg.senderJid !== "" ? msg.senderJid : msg.chatJid;

    // Log de inbound (W5/W6): depois do dedupe/eco (não duplica entrega dupla
    // do WAHA nem loga eco do próprio bot), antes dos filtros de chat/dono —
    // TODO inbound real entra no log. session_id é o mapeamento atual do chat
    // (pode ser undefined antes do 1º prompt — o history aceita sem session).
    try {
      messageLog?.logInbound(msg, store.getSession(msg.chatJid)?.sessionId);
    } catch (err) {
      logger?.warn({ err, chatJid: msg.chatJid }, "falha no log de mensagem (não bloqueia o fluxo)");
    }

    // 1c. Aprendizado LID→PN antes do router: se o PN alternativo do payload
    //     já está registrado, o LID vira alias do mesmo contato e é admitido.
    learnLidAlias(msg);
    // Alias LID de DONO (fix chat-silencioso-owner-lid): o dono precisa ser
    // reconhecido JÁ na 1ª mensagem, antes do owner-check — sem isso o dono
    // com senderJid *@lid era tratado como chat-only e "/" era descartado.
    learnOwnerLid(msg);

    // 2. ROUTER (feat/auto-chat-modes): decisão única de admissão, DEPOIS do
    //    dedupe e do anti-eco. ignore → log info + return, SEM reply.
    const decision = routeDecision(msg, {
      mode: store.getMode(),
      // Gate multi-chat (contrato ciclo 2 preservado): sem BOT_JID o
      // multi-chat está DESLIGADO — nenhum chat registrado é admitido, EXCETO
      // o grupo-alvo legado (GROUP_JID, registrado no boot com access 'full') —
      // na develop o grupo funcionava SEM BOT_JID e isso não muda.
      chatAccess: (jid) =>
        multiChat || jid === groupJid ? store.getChatAccess(jid) : undefined,
      isSelfChat: (jid) => multiChat && isSelfChatAny(jid, [...botJids]),
    });
    if (decision.action === "ignore") {
      // Fase A (feat/owner-commands-anywhere; decisão do Vicente): ONLY no
      // reason "nao-autorizada", o DONO pode comando "/" (responde no chat
      // de origem) e decisão de permissão pendente. Broadcast/status NUNCA
      // liberaliza (ruído não executa comando nem resolve permissão).
      // Qualquer OUTRO texto continua descartado: chat não autorizado NUNCA
      // vira canal de prompt.
      if (decision.reason === IGNORE_UNAUTHORIZED) {
        const ownerHere = isOwner(sender, ownerList()) || fromMeClass === "self-chat-owner";
        if (ownerHere) {
          if (msg.text.startsWith("/")) {
            if (commands !== undefined) {
              logger?.info(
                { chatJid: msg.chatJid, texto: msg.text },
                "comando do dono ao router (chat não registrado)",
              );
              void commands
                .handleCommand(msg.text, { chatJid: msg.chatJid, senderJid: sender, isOwner: true })
                .then((result) => {
                  if (result.reply !== undefined && result.reply !== "") {
                    // Resposta do comando volta ao chat DE ORIGEM.
                    return sendTo(msg.chatJid, result.reply);
                  }
                })
                .catch((err: unknown) => {
                  logger?.warn({ err, chatJid: msg.chatJid }, "falha ao executar comando do dono");
                });
              return;
            }
            // Sem router injetado: paridade MVP — "/" vai ao permissions
            // (ciclo de permissão trata "/" como não-resposta).
            logger?.info(
              { chatJid: msg.chatJid, texto: msg.text },
              "mensagem roteada a permissions (comando, chat não registrado)",
            );
            permissions?.onOwnerMessage(msg.text);
            return;
          }
          if (permissions?.hasPending?.() === true && parseDecision(msg.text) !== null) {
            logger?.info(
              { chatJid: msg.chatJid, texto: msg.text },
              "decisão do dono roteada a permissions (chat não registrado)",
            );
            permissions.onOwnerMessage(msg.text);
            return;
          }
        }
        // Auto-atendimento LID (feat/lid-autochat): contato @lid ainda não
        // registrado → resolve LID→PN e decide (chat novo / blacklist /
        // descarte com log). Assíncrono de fio: a mensagem original segue
        // descartada NESTA passada; no caminho 1 o handler re-processa.
        void handleUnauthorizedLid(msg);
      }
      logger?.info(
        { chatJid: msg.chatJid, senderJid: msg.senderJid, reason: decision.reason },
        "mensagem descartada pelo router",
      );
      return;
    }

    // 3. Papéis. Dono = OWNER_JIDS (número OU LID) OU dono digitando no
    //    self-chat (fromMe sem id no cache de enviados).
    const owner = isOwner(sender, ownerList()) || fromMeClass === "self-chat-owner";

    // 4. Rate limit (janela fixa por minuto, GLOBAL — semântica mantida).
    if (!underRateLimit()) {
      logger?.info({ chatJid: msg.chatJid }, "mensagem descartada: rate limit");
      return;
    }

    if (decision.action === "admin") {
      // Console do dono (self-chat): fluxo atual — decisões de permissão,
      // comandos (ctx.isAutoChat = true) e prompt na sessão do console.
      if (!owner) {
        logger?.info({ chatJid: msg.chatJid, senderJid: msg.senderJid }, "mensagem descartada: não é o dono");
        return;
      }
      handleOwnerMessage(msg, true);
      return;
    }

    // action "prompt": fluxo de prompt na ORIGEM, com gating do grupo
    // PRESERVADO — em @g.us só mensagem do dono vira prompt (participantes
    // não-dono = contexto: descartados com log, exatamente como na develop);
    // o router apenas ADMITE o chat. Em chat individual autorizado, não-dono
    // segue chat-only (só conversa — nunca comandos nem decisões).
    if (msg.chatJid.endsWith("@g.us") && !owner) {
      logger?.info(
        { chatJid: msg.chatJid, senderJid: msg.senderJid },
        "mensagem descartada: contexto do grupo (participante não é o dono, não vira prompt)",
      );
      return;
    }
    if (!owner) {
      // chat-only: SÓ prompt — nunca comandos, nunca decisões; pergunta
      // pendente NÃO captura texto de chat-only.
      if (msg.text.startsWith("/")) {
        logger?.info({ chatJid: msg.chatJid }, "comando descartado: chat-only não executa comandos");
        return;
      }
      if (permissions?.hasPending?.() === true && parseDecision(msg.text) !== null) {
        logger?.info({ chatJid: msg.chatJid }, "decisão ignorada: vem de chat-only (não é o dono)");
        return;
      }
      logger?.info({ chatJid: msg.chatJid, texto: msg.text.slice(0, 80) }, "prompt de chat-only aceito");
      // Mídia (A4): anexo preparado DEPOIS das regras de permissão/chat.
      void prepareMedia(msg).then((prepared) => {
        if (prepared === null) return;
        enqueuePreparedPrompt(prepared, msg.chatJid);
      });
      return;
    }

    // Dono (grupo-alvo, self-chat ou chat individual autorizado).
    handleOwnerMessage(msg, false);
  }

  /**
   * Fluxo do dono (decisões de permissão ANTES de comandos, comandos "/" ao
   * router, resto é prompt):
   *   - pergunta pendente (hasPending()) → TODO texto (menos "/") é resposta
   *     potencial: vai a permissions.onOwnerMessage;
   *   - "/" → commands.handleCommand (ciclo 2; no auto-chat ctx.isAutoChat =
   *     true — guarda de config /chat * e /admin * do contrato D5); sem
   *     router injetado, cai no permissions (MVP preservado);
   *   - decisão solta (SIM/NÃO/SEMPRE…) → permissions.onOwnerMessage.
   */
  function handleOwnerMessage(msg: InboundMessage, isAutoChat: boolean): void {
    // Mesmo fallback do handleMessage: em 1:1 sem participant, o remetente é o chat.
    const sender = msg.senderJid !== "" ? msg.senderJid : msg.chatJid;
    const isDecision = parseDecision(msg.text) !== null;
    const pending = permissions?.hasPending?.() === true;
    if (permissions && pending && !msg.text.startsWith("/")) {
      logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "mensagem roteada a permissions (pendente)");
      permissions.onOwnerMessage(msg.text);
      return;
    }
    if (msg.text.startsWith("/")) {
      if (commands !== undefined) {
        logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "comando do dono ao router");
        void commands
          .handleCommand(msg.text, {
            chatJid: msg.chatJid,
            senderJid: sender,
            isOwner: true,
            ...(isAutoChat ? { isAutoChat: true } : {}),
          })
          .then((result) => {
            if (result.reply !== undefined && result.reply !== "") {
              // Resposta do comando volta ao chat DE ORIGEM.
              return sendTo(msg.chatJid, result.reply);
            }
          })
          .catch((err: unknown) => {
            logger?.warn({ err, chatJid: msg.chatJid }, "falha ao executar comando do dono");
          });
        return;
      }
      logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "mensagem roteada a permissions (comando)");
      permissions?.onOwnerMessage(msg.text);
      return;
    }
    if (permissions && isDecision) {
      logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "mensagem roteada a permissions (decisão)");
      permissions.onOwnerMessage(msg.text);
      return;
    }

    logger?.info({ chatJid: msg.chatJid, texto: msg.text.slice(0, 80) }, "prompt do dono aceito");
    void prepareMedia(msg).then((prepared) => {
      if (prepared === null) return;
      enqueuePreparedPrompt(prepared, msg.chatJid);
    });
  }

  adapter.onMessage(handleMessage);
  void adapter.start().catch((err) => {
    logger?.error({ err }, "falha ao iniciar adapter");
    throw err;
  });

  // ---- /reload e /reset ----
  const RELOAD_REMOVED = "🔄 Sessão recarregada — próximo prompt abre contexto novo";
  const RELOAD_NONE = "🔄 Nenhuma sessão ativa para este chat — próximo prompt criará uma nova";
  // /reset (fix caso ses_d3b17ff34ffe): zera o histórico vencido da sessão.
  // Confirmação SEM marcador — o bridge adiciona o prefixo padrão do dono.
  const RESET_REMOVED = "Sessão do chat reiniciada.";
  const RESET_NONE = RELOAD_NONE;

  /** Mecânica compartilhada /reload e /reset: apaga o mapping chat→session no
   * store (job na CADEIA da fila); ensureSession cria sessão NOVA no próximo
   * prompt. Erro relança para o router virar reply de erro — a fila segue
   * viva para os jobs seguintes. */
  function dropChatSession(chatJid: string, origem: string, replyRemovida: string, replyNenhuma: string): Promise<string> {
    return enqueue(chatJid, async () => {
      const removed = store.deleteSession(chatJid);
      logger?.info({ chatJid, removed, origem }, "sessão descartada");
      return removed ? replyRemovida : replyNenhuma;
    });
  }

  function reloadSession(chatJid: string): Promise<string> {
    return dropChatSession(chatJid, "/reload", RELOAD_REMOVED, RELOAD_NONE);
  }

  function resetSession(chatJid: string): Promise<string> {
    return dropChatSession(chatJid, "/reset", RESET_REMOVED, RESET_NONE);
  }

  /** /reset GLOBAL: itera as sessões do store e derruba cada uma com a MESMA
   * mecânica do drop por chat (dropChatSession — job na cadeia da fila). Um
   * drop que rejeita não aborta o lote: loga warn e desconta da contagem.
   * chat_agents não é tocado — o ensureSession recria cada sessão com o
   * agente atribuído/default no próximo prompt. */
  async function resetAllSessions(): Promise<number> {
    const rows = store.listSessions();
    let ok = 0;
    for (const row of rows) {
      try {
        await dropChatSession(row.chatJid, "/reset", RESET_REMOVED, RESET_NONE);
        ok += 1;
      } catch (err) {
        logger?.warn({ err, chatJid: row.chatJid, origem: "/reset" }, "reset global: falha ao derrubar sessão (lote segue)");
      }
    }
    logger?.info({ total: rows.length, resetadas: ok, origem: "/reset" }, "reset global de sessões");
    return ok;
  }

  return {
    stop: () => adapter.stop(),
    reloadSession,
    resetSession,
    resetAllSessions,
    isSelfChatJid: (jid: string): boolean => multiChat && isSelfChatAny(jid, [...botJids]),
    agentForChat: (jid: string): string => resolveAgentForChat(jid, { store, botJids: [...botJids] }),
  };
}
