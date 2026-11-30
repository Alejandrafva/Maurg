// Acciones que puede hacer el dueño (o su asistente con IA, o Claude por MCP) sobre los chats:
// ver la bandeja, leer un chat, mandar mensajes y fotos, pausar la IA...
// Las mismas herramientas se usan en:
//   - el asistente personal (chat "Mensajes para ti" en WhatsApp y pestaña Asistente del panel),
//   - la API  GET /api/tools  y  POST /api/tools/:nombre,
//   - el servidor MCP (mcp/whatsapp-mcp.js) para Claude Desktop / Claude Code.
import * as store from "./store.js";
import * as waqr from "./channels/waqr.js";
import { sendReply, channelStatus } from "./channels/index.js";

// Máximo de mensajes al día a personas que nunca te escribieron (protege el número de bloqueos).
export const MAX_COLD_PER_DAY = Number(process.env.WA_MAX_NUEVOS_DIA || 20);

const CHANNEL_NAME = { whatsapp: "WhatsApp (Meta)", whatsappqr: "WhatsApp", instagram: "Instagram", facebook: "Facebook", prueba: "Prueba" };
const ROLE_NAME = { customer: "Cliente", assistant: "IA", owner: "Tú" };

const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const digitsOf = (s) => String(s ?? "").replace(/\D/g, "");

function phoneOf(conv) {
  return conv.channel === waqr.CHANNEL ? waqr.phoneOf(conv.userId) : conv.channel === "whatsapp" ? "+" + conv.userId : "";
}

function when(ts) {
  return new Date(ts).toLocaleString("es-VE", { timeZone: process.env.TZ_NEGOCIO || "America/Caracas", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Busca chats por clave exacta, número de teléfono (últimos 10 dígitos) o parte del nombre. */
export function findChats(query) {
  const q = String(query ?? "").trim();
  if (!q) return [];
  const exact = store.getConversationByKey(q);
  if (exact) return [exact];
  const all = store.listConversations().map((c) => store.getConversationByKey(c.key));
  const d = digitsOf(q);
  if (d.length >= 7) {
    const tail = d.slice(-10);
    const byPhone = all.filter((c) => digitsOf(c.userId).endsWith(tail));
    if (byPhone.length) return byPhone;
  }
  const fq = fold(q);
  const exactName = all.filter((c) => fold(c.name) === fq);
  if (exactName.length) return exactName;
  return all.filter((c) => c.name && fold(c.name).includes(fq));
}

function describe(c) {
  return [c.name || "(sin nombre)", phoneOf(c), CHANNEL_NAME[c.channel] || c.channel].filter(Boolean).join(" · ");
}

function oneChat(query) {
  const found = findChats(query);
  if (!found.length) throw new Error(`No encontré ningún chat que coincida con "${query}".`);
  if (found.length > 1) {
    throw new Error(`Hay ${found.length} chats que coinciden con "${query}": ${found.slice(0, 8).map((c) => `${describe(c)} [${c.key}]`).join("; ")}. Usa la clave del chat.`);
  }
  return found[0];
}

// Chat al que se le va a escribir: uno existente, o uno nuevo si "para" es un número con WhatsApp.
async function targetChat(para) {
  const found = findChats(para);
  if (found.length === 1) return found[0];
  if (found.length > 1) oneChat(para); // lanza el error con las opciones
  if (digitsOf(para).length < 7) throw new Error(`No encontré ningún chat de "${para}". Para escribirle a alguien nuevo dame su número de teléfono.`);
  const jid = await waqr.resolveNumber(para);
  return store.getConversation(waqr.CHANNEL, jid);
}

async function sendToChat(conv, reply, logText) {
  const cold = !conv.messages.some((m) => m.role === "customer");
  if (cold && store.coldSendsLeft(MAX_COLD_PER_DAY) <= 0) {
    throw new Error(
      `Llegaste al límite de ${MAX_COLD_PER_DAY} mensajes por día a personas que nunca te han escrito. Es para que WhatsApp no bloquee tu número. Sigue mañana (o sube WA_MAX_NUEVOS_DIA bajo tu propio riesgo).`,
    );
  }
  await sendReply(conv, reply);
  if (cold) store.countColdSend();
  store.appendMessage(conv, "owner", logText, reply.type === "image" ? { images: [reply.file] } : {});
  return cold;
}

export const TOOLS = [
  {
    name: "ver_chats",
    description: "Lista los chats más recientes de WhatsApp, Instagram y Facebook: nombre, número, último mensaje y si alguno necesita atención.",
    input_schema: {
      type: "object",
      properties: {
        solo_pendientes: { type: "boolean", description: "true = solo los que piden atención de una persona" },
        cantidad: { type: "integer", description: "Cuántos chats (por defecto 15, máximo 50)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "leer_chat",
    description: "Lee los últimos mensajes de un chat. 'chat' puede ser el nombre del contacto, su número o la clave del chat.",
    input_schema: {
      type: "object",
      properties: { chat: { type: "string" }, cantidad: { type: "integer", description: "Cuántos mensajes (por defecto 20, máximo 100)" } },
      required: ["chat"],
      additionalProperties: false,
    },
  },
  {
    name: "enviar_mensaje",
    description:
      "Envía un mensaje de texto en nombre del dueño. 'para' es el nombre, el número (p. ej. 0412-555-1234) o la clave de un chat. A números nuevos solo se puede escribir por el WhatsApp conectado con QR.",
    input_schema: {
      type: "object",
      properties: { para: { type: "string" }, texto: { type: "string" } },
      required: ["para", "texto"],
      additionalProperties: false,
    },
  },
  {
    name: "enviar_foto_producto",
    description: "Envía a un chat la foto de un producto del catálogo (usa buscar_productos para obtener el id).",
    input_schema: {
      type: "object",
      properties: { para: { type: "string" }, producto_id: { type: "string" }, indice_foto: { type: "integer", description: "0 = primera foto" } },
      required: ["para", "producto_id"],
      additionalProperties: false,
    },
  },
  {
    name: "buscar_productos",
    description: "Busca en el inventario por nombre, modelo, SKU o categoría. Devuelve id, precio, stock y cantidad de fotos.",
    input_schema: { type: "object", properties: { consulta: { type: "string" } }, required: ["consulta"], additionalProperties: false },
  },
  {
    name: "pausar_ia",
    description: "Pausa (pausar=true) o reactiva (pausar=false) las respuestas automáticas de la IA en un chat.",
    input_schema: {
      type: "object",
      properties: { chat: { type: "string" }, pausar: { type: "boolean" } },
      required: ["chat", "pausar"],
      additionalProperties: false,
    },
  },
  {
    name: "marcar_atendido",
    description: "Quita el aviso de 'atender' de un chat cuando ya se resolvió.",
    input_schema: { type: "object", properties: { chat: { type: "string" } }, required: ["chat"], additionalProperties: false },
  },
  {
    name: "estado_conexiones",
    description: "Dice si el WhatsApp con QR está conectado (y con qué número), y qué canales de Meta están configurados.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));
export const isOwnerTool = (name) => TOOL_NAMES.has(name);

/** Ejecuta una herramienta y devuelve el resultado en texto. Lanza un Error si algo falla. */
export async function runOwnerTool(name, input = {}) {
  switch (name) {
    case "ver_chats": {
      const n = Math.min(50, Math.max(1, Number(input.cantidad) || 15));
      const list = store
        .listConversations()
        .filter((c) => c.channel !== "prueba" && (!input.solo_pendientes || c.needsHuman))
        .slice(0, n);
      if (!list.length) return input.solo_pendientes ? "No hay chats pendientes 🎉" : "Todavía no hay chats.";
      return list
        .map((c) => {
          const flags = [c.needsHuman && `⚠️ atender (${c.handoffReason || "sin motivo"})`, !c.botEnabled && "IA pausada"].filter(Boolean).join(", ");
          const last = c.last ? `${ROLE_NAME[c.last.role] || c.last.role}: ${c.last.text.slice(0, 80)}` : "(vacío)";
          return `- ${describe(c)} [${c.key}] ${when(c.updatedAt)} — ${last}${flags ? ` — ${flags}` : ""}`;
        })
        .join("\n");
    }
    case "leer_chat": {
      const c = oneChat(input.chat);
      const n = Math.min(100, Math.max(1, Number(input.cantidad) || 20));
      const lines = c.messages.slice(-n).map((m) => `[${when(m.at)}] ${ROLE_NAME[m.role] || m.role}: ${m.text}${m.images?.length ? " [foto]" : ""}`);
      const flags = [c.needsHuman && `⚠️ Pide atención: ${c.handoffReason || ""}`, !c.botEnabled && "IA pausada en este chat"].filter(Boolean);
      return [`Chat: ${describe(c)} [${c.key}]`, ...flags, ...lines].join("\n") || "(sin mensajes)";
    }
    case "enviar_mensaje": {
      const texto = String(input.texto ?? "").trim();
      if (!texto) throw new Error("El mensaje está vacío.");
      const c = await targetChat(input.para);
      const cold = await sendToChat(c, { type: "text", text: texto }, texto);
      return `✅ Enviado a ${describe(c)}.${cold ? ` (Primer mensaje a esta persona: te quedan ${store.coldSendsLeft(MAX_COLD_PER_DAY)} hoy.)` : ""}`;
    }
    case "enviar_foto_producto": {
      const p = store.getProduct(input.producto_id);
      if (!p) throw new Error(`No existe el producto ${input.producto_id}. Búscalo con buscar_productos.`);
      const file = p.photos[input.indice_foto ?? 0] ?? p.photos[0];
      if (!file) throw new Error(`${p.name} no tiene fotos cargadas.`);
      const caption = [p.name, p.model].filter(Boolean).join(" ");
      const c = await targetChat(input.para);
      await sendToChat(c, { type: "image", file, caption }, `[foto: ${caption}]`);
      return `✅ Foto de ${p.name} enviada a ${describe(c)}.`;
    }
    case "buscar_productos": {
      const { currency } = store.getSettings();
      const found = store.searchProducts(input.consulta, 10);
      if (!found.length) return "Sin resultados.";
      return found
        .map((p) => `- id=${p.id} | ${[p.name, p.model].filter(Boolean).join(" ")} | ${p.price == null ? "sin precio" : `${p.price} ${currency}`} | ${p.stock == null ? "stock no informado" : p.stock > 0 ? `${p.stock} disponibles` : "AGOTADO"} | ${p.photos.length} foto(s)`)
        .join("\n");
    }
    case "pausar_ia": {
      const c = oneChat(input.chat);
      store.updateConversation(c.key, { botEnabled: !input.pausar });
      return `${input.pausar ? "⏸ IA pausada" : "▶️ IA reactivada"} en el chat de ${describe(c)}.`;
    }
    case "marcar_atendido": {
      const c = oneChat(input.chat);
      store.updateConversation(c.key, { needsHuman: false });
      return `✔ Chat de ${describe(c)} marcado como atendido.`;
    }
    case "estado_conexiones": {
      const s = channelStatus();
      const qr = s.whatsappQr;
      return [
        `WhatsApp con QR: ${qr.estado}${qr.me ? ` (número ${waqr.phoneOf(qr.me.id) || qr.me.id})` : ""}${qr.error ? ` — ${qr.error}` : ""}`,
        `IA responde sola en WhatsApp QR: ${store.getSettings().waAutoReply ? "sí" : "no"}`,
        `WhatsApp (API de Meta): ${s.whatsapp ? "configurado" : "no"}, Instagram: ${s.instagram ? "sí" : "no"}, Facebook: ${s.facebook ? "sí" : "no"}`,
        `Mensajes a personas nuevas que quedan hoy: ${store.coldSendsLeft(MAX_COLD_PER_DAY)} de ${MAX_COLD_PER_DAY}`,
      ].join("\n");
    }
    default:
      throw new Error(`Herramienta desconocida: ${name}`);
  }
}
