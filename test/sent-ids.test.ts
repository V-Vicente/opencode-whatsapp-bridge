import { describe, expect, it, vi, afterEach } from "vitest";

import { isSelfChat, normalizeUserPart } from "../src/config.js";
import { classifyFromMe, normalizeMessageId, SentIds } from "../src/sent-ids.js";

const BOT = "5511000000000";

function classify(over: Partial<Parameters<typeof classifyFromMe>[0]> = {}) {
  return classifyFromMe({
    fromMe: true,
    chatJid: "5511000000000@s.whatsapp.net",
    id: "MSG-1",
    botJids: [BOT],
    sentIds: new SentIds(),
    ...over,
  });
}

describe("isSelfChat / normalizeUserPart", () => {
  it("compara por user part: cobre @s.whatsapp.net e @lid", () => {
    expect(isSelfChat("5511000000000@s.whatsapp.net", "5511000000000")).toBe(true);
    expect(isSelfChat("5511000000000@lid", BOT)).toBe(true);
    expect(isSelfChat(BOT, "5511000000000@s.whatsapp.net")).toBe(true);
    expect(isSelfChat("5511999999999@s.whatsapp.net", BOT)).toBe(false);
    expect(isSelfChat("5511999999999@lid", BOT)).toBe(false);
    // botJid vazio (monousuário legado) = nunca self-chat
    expect(isSelfChat(BOT, "")).toBe(false);
  });

  it("normalizeUserPart: número puro, @s.whatsapp.net e @lid", () => {
    expect(normalizeUserPart("5511")).toBe("5511");
    expect(normalizeUserPart("5511@s.whatsapp.net")).toBe("5511");
    expect(normalizeUserPart("5511@lid")).toBe("5511");
    expect(normalizeUserPart("")).toBe("");
  });
});

describe("SentIds", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("record → isEcho true; id desconhecido → false; vazio nunca é eco", () => {
    const sent = new SentIds();
    sent.record("MSG-1");
    expect(sent.isEcho("MSG-1")).toBe(true);
    expect(sent.isEcho("MSG-2")).toBe(false);
    expect(sent.isEcho("")).toBe(false);
    sent.record(""); // ignorado
  });

  it("TTL de 10min: vira eco-velho (false) e purge não cresce", () => {
    vi.useFakeTimers();
    const sent = new SentIds();
    vi.setSystemTime(0);
    sent.record("MSG-1");
    vi.setSystemTime(9 * 60 * 1000);
    expect(sent.isEcho("MSG-1")).toBe(true);
    vi.setSystemTime(11 * 60 * 1000);
    expect(sent.isEcho("MSG-1")).toBe(false);
  });

  it("normaliza id: keyId cru do sendText casa com id serializado do webhook", () => {
    expect(normalizeMessageId("3EB0ABC")).toBe("3EB0ABC");
    expect(normalizeMessageId("true_3187419385937@lid_3EB0ABC")).toBe("3EB0ABC");
    expect(normalizeMessageId("true_120363@g.us_3EB0ABC_5511999@s.whatsapp.net")).toBe("3EB0ABC");
    const sent = new SentIds();
    sent.record("3EB0ABC");
    expect(sent.isEcho("true_3187419385937@lid_3EB0ABC")).toBe(true);
    expect(sent.isEcho("true_120363@g.us_3EB0ABC_5511999@s.whatsapp.net")).toBe(true);
    expect(sent.isEcho("true_3187419385937@lid_OUTRO")).toBe(false);
  });

  it("fallback por texto: eco idêntico é reconhecido na janela curta e expira", () => {
    vi.useFakeTimers();
    const sent = new SentIds();
    vi.setSystemTime(0);
    sent.recordText("resposta enviada");
    expect(sent.isEchoText("resposta enviada")).toBe(true);
    expect(sent.isEchoText("outra")).toBe(false);
    vi.setSystemTime(61_000);
    expect(sent.isEchoText("resposta enviada")).toBe(false);
  });
});

describe("classifyFromMe", () => {
  it("eco: id ∈ sentIds (mesmo em self-chat)", () => {
    const sent = new SentIds();
    sent.record("RESPOSTA-1");
    expect(classify({ id: "RESPOSTA-1", sentIds: sent })).toBe("echo");
    // eco tem prioridade sobre self-chat
    expect(classify({ id: "RESPOSTA-1", sentIds: sent, botJids: [""], })).toBe("echo");
  });

  it("self-chat-owner: !eco && chatJid é self-chat do bot (inclui @lid)", () => {
    expect(classify({ id: "DONO-1", sentIds: new SentIds() })).toBe("self-chat-owner");
    expect(classify({ id: "DONO-1", chatJid: "5511000000000@lid" })).toBe("self-chat-owner");
  });

  it("from-me-other: fromMe fora do self-chat e fora do cache (grupo)", () => {
    expect(
      classify({ chatJid: "1203630@g.us", id: "DONO-GRUPO", sentIds: new SentIds() }),
    ).toBe("from-me-other");
    // !fromMe por convenção cai fora das classes "de mim"
    expect(classify({ fromMe: false, chatJid: "1203630@g.us" })).toBe("from-me-other");
  });

  it("eco por texto (fallback) tem prioridade sobre self-chat-owner", () => {
    const sent = new SentIds();
    sent.recordText("resposta recém-enviada");
    expect(classify({ id: "ID-NOVO", text: "resposta recém-enviada", sentIds: sent })).toBe("echo");
    expect(classify({ id: "ID-NOVO", text: "msg do dono", sentIds: sent })).toBe("self-chat-owner");
  });
});
