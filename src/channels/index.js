// Envía una respuesta por el canal que corresponda (API de Meta o WhatsApp con QR).
import * as meta from "./meta.js";
import * as waqr from "./waqr.js";

/** target: { channel, userId, phoneNumberId? } — reply: { type: "text", text } | { type: "image", file, caption } */
export async function sendReply(target, reply) {
  if (target.channel === waqr.CHANNEL) return waqr.sendReply(target.userId, reply);
  if (target.channel === "prueba" || target.channel === "asistente") return; // chats internos del panel
  return meta.sendReply(target, reply);
}

export function channelStatus() {
  return { ...meta.channelStatus(), whatsappQr: waqr.status() };
}
