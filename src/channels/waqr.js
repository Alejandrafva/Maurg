// WhatsApp conectado con un código QR (como WhatsApp Web), sin pasar por la API de Meta.
// Usa Baileys (https://github.com/WhiskeySockets/Baileys), gratis y de código abierto.
//
// ⚠️ No es la forma oficial: WhatsApp puede bloquear el número si detecta spam.
//    Úsalo con un número secundario y sin mandar mensajes masivos.
//
// La sesión (las llaves que se crean al escanear el QR) se guarda en "wa-auth.json",
// en Supabase si está configurado, para no tener que escanear de nuevo tras un reinicio.
import QRCode from "qrcode";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  generateMessageIDV2,
  getContentType,
  initAuthCreds,
  isJidBroadcast,
  isJidGroup,
  isLidUser,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
} from "baileys";
import { loadBlob, saveBlob, removeBlob, readFile, isUrl, mimeOf } from "../files.js";

export const CHANNEL = "whatsappqr";
const AUTH_FILE = "wa-auth.json";

// ---------- Sesión guardada ----------
let auth = null; // { creds, keys: { [tipo]: { [id]: valor } } }
let authSaveTimer = null;
let authWriting = Promise.resolve();

async function loadAuth() {
  const text = await loadBlob(AUTH_FILE).catch((e) => {
    console.error("[whatsapp-qr] no se pudo leer la sesión:", e.message);
    return null;
  });
  if (text) {
    try {
      return JSON.parse(text, BufferJSON.reviver);
    } catch {}
  }
  return { creds: initAuthCreds(), keys: {} };
}

function saveAuthSoon() {
  clearTimeout(authSaveTimer);
  authSaveTimer = setTimeout(flushAuth, 1000);
}

export function flushAuth() {
  clearTimeout(authSaveTimer);
  if (!auth) return authWriting;
  const text = JSON.stringify(auth, BufferJSON.replacer);
  authWriting = authWriting.then(() => saveBlob(AUTH_FILE, text)).catch((e) => console.error("[whatsapp-qr] guardar sesión:", e.message));
  return authWriting;
}

function authState() {
  return {
    creds: auth.creds,
    keys: {
      get: async (type, ids) => {
        const out = {};
        for (const id of ids) {
          let value = auth.keys[type]?.[id];
          if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
          out[id] = value;
        }
        return out;
      },
      set: async (data) => {
        for (const type in data) {
          auth.keys[type] ??= {};
          for (const id in data[type]) {
            const value = data[type][id];
            if (value) auth.keys[type][id] = value;
            else delete auth.keys[type][id];
          }
        }
        saveAuthSoon();
      },
    },
  };
}

// ---------- Estado de la conexión ----------
// estado: "apagado" | "conectando" | "esperando_qr" | "conectado"
const state = { estado: "apagado", qr: null, qrDataUrl: null, me: null, error: "" };
let sock = null;
let handlers = { onMessage: () => {}, onHistory: () => {} };
let reconnectTimer = null;
let retries = 0;
let wanted = false; // el dueño pidió conectar

// Logger mínimo: Baileys habla mucho; solo mostramos errores.
const quiet = { level: "error", child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error: (o, m) => console.error("[whatsapp-qr]", m || "", o?.err?.message || "") };

export function setHandlers(h) {
  handlers = { ...handlers, ...h };
}

export function status() {
  return { estado: state.estado, qr: state.qrDataUrl, me: state.me, error: state.error, sesionGuardada: Boolean(auth?.creds?.me) };
}

export const isConnected = () => state.estado === "conectado";

// Números propios (PN y LID) para reconocer el chat "Mensajes para ti mismo".
function myJids() {
  if (!sock?.user) return [];
  return [sock.user.id, sock.user.lid].filter(Boolean).map((j) => jidNormalizedUser(j));
}

/** Arranca la conexión. Si no hay sesión guardada, aparece un QR para escanear. */
export async function connect() {
  wanted = true;
  clearTimeout(reconnectTimer);
  if (sock && state.estado !== "apagado") return status();
  auth ??= await loadAuth();
  state.estado = "conectando";
  state.error = "";

  sock = makeWASocket({
    auth: authState(),
    logger: quiet,
    browser: Browsers.ubuntu("Vendedor IA"),
    markOnlineOnConnect: false, // así te siguen llegando las notificaciones al celular
    syncFullHistory: false,
    getMessage: async () => undefined,
  });
  const current = sock;
  let sawQr = false;

  sock.ev.on("creds.update", () => saveAuthSoon());

  sock.ev.on("connection.update", async (u) => {
    if (current !== sock) return; // un socket viejo
    if (u.qr) {
      sawQr = true;
      state.estado = "esperando_qr";
      state.qr = u.qr;
      state.qrDataUrl = await QRCode.toDataURL(u.qr, { margin: 1, width: 280 }).catch(() => null);
    }
    if (u.connection === "open") {
      retries = 0;
      state.estado = "conectado";
      state.qr = state.qrDataUrl = null;
      state.me = { id: jidNormalizedUser(sock.user.id), nombre: sock.user.name || "" };
      console.log(`[whatsapp-qr] conectado como ${state.me.id}`);
      flushAuth();
    }
    if (u.connection === "close") {
      const err = u.lastDisconnect?.error;
      const code = err?.output?.statusCode;
      console.error(`[whatsapp-qr] conexión cerrada (${code ?? "sin código"}): ${err?.message || ""}`);
      sock = null;
      state.qr = state.qrDataUrl = null;
      state.estado = "apagado";
      if (code === DisconnectReason.loggedOut) {
        state.error = "Se cerró la sesión desde el celular. Vuelve a conectar y escanea el QR.";
        state.me = null;
        await clearAuth();
        return;
      }
      if (code === DisconnectReason.connectionReplaced) {
        state.error = "Se abrió esta misma sesión en otro lugar. Vuelve a conectar si quieres usarla aquí.";
        return;
      }
      if (!wanted) return;
      // Sin sesión y sin escanear: se queda apagado hasta que el dueño pida otro QR.
      if (!auth.creds.me && code !== DisconnectReason.restartRequired) {
        state.error = sawQr
          ? "El código QR venció. Pulsa Conectar para generar otro."
          : `No se pudo conectar con WhatsApp (${err?.message || "sin respuesta"}). Revisa la conexión a internet del servidor e inténtalo de nuevo.`;
        return;
      }
      const wait = code === DisconnectReason.restartRequired ? 0 : Math.min(60_000, 2000 * 2 ** retries++);
      state.estado = "conectando";
      reconnectTimer = setTimeout(() => connect().catch((e) => console.error("[whatsapp-qr]", e.message)), wait);
    }
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (current !== sock) return;
    for (const m of messages) {
      const parsed = parseWaMessage(m, myJids());
      if (!parsed) continue;
      // Mensajes de clientes: solo los nuevos ("notify"). Los tuyos desde el celular: también "append".
      if (!parsed.fromMe && type !== "notify") continue;
      if (parsed.fromMe && Date.now() - parsed.at > 5 * 60_000) continue;
      Promise.resolve(handlers.onMessage(parsed, m)).catch((e) => console.error("[whatsapp-qr] mensaje:", e));
    }
  });

  // Al vincular, WhatsApp manda los chats recientes: los mostramos en el panel (sin que la IA responda).
  sock.ev.on("messaging-history.set", ({ chats, contacts, messages }) => {
    if (current !== sock) return;
    const names = new Map();
    for (const c of contacts || []) names.set(jidNormalizedUser(c.id), c.name || c.notify || c.verifiedName || "");
    for (const c of chats || []) if (c.name) names.set(jidNormalizedUser(c.id), c.name);
    const parsed = (messages || []).map((m) => parseWaMessage(m, myJids())).filter((p) => p && !p.self);
    Promise.resolve(handlers.onHistory(parsed, names)).catch((e) => console.error("[whatsapp-qr] historial:", e));
  });

  return status();
}

async function clearAuth() {
  auth = { creds: initAuthCreds(), keys: {} };
  clearTimeout(authSaveTimer);
  await removeBlob(AUTH_FILE).catch((e) => console.error("[whatsapp-qr] borrar sesión:", e.message));
}

/** Cierra la sesión (el celular deja de mostrar este dispositivo vinculado). */
export async function logout() {
  wanted = false;
  clearTimeout(reconnectTimer);
  const s = sock;
  sock = null;
  if (s) await s.logout().catch(() => s.end?.());
  state.estado = "apagado";
  state.me = null;
  state.qr = state.qrDataUrl = null;
  state.error = "";
  await clearAuth();
}

/** Al arrancar el servidor: si ya había una sesión guardada, reconecta sola. */
export async function resume() {
  auth ??= await loadAuth();
  if (auth.creds.me) await connect();
}

// ---------- Recepción ----------
const IGNORED_TYPES = new Set(["protocolMessage", "reactionMessage", "senderKeyDistributionMessage", "messageContextInfo", "pollUpdateMessage", "keepInChatMessage", "editedMessage", "pinInChatMessage"]);
const TYPE_LABEL = { audioMessage: "una nota de voz", videoMessage: "un video", stickerMessage: "un sticker", documentMessage: "un documento", locationMessage: "una ubicación", contactMessage: "un contacto", liveLocationMessage: "su ubicación en vivo" };

/**
 * Convierte un mensaje de Baileys en { jid, name, messageId, fromMe, self, text, hasImage, at }.
 * Devuelve null si no es un chat individual o no tiene contenido útil.
 */
export function parseWaMessage(m, mine = []) {
  const key = m?.key;
  if (!key?.remoteJid) return null;
  if (isJidGroup(key.remoteJid) || isJidBroadcast(key.remoteJid) || key.remoteJid.endsWith("@newsletter")) return null;
  const content = normalizeMessageContent(m.message);
  const type = getContentType(content);
  if (!type || IGNORED_TYPES.has(type)) return null;

  // Preferimos el número de teléfono (PN) sobre el identificador anónimo (LID) de WhatsApp.
  const remote = jidNormalizedUser(key.remoteJid);
  const alt = key.remoteJidAlt ? jidNormalizedUser(key.remoteJidAlt) : "";
  const jid = isLidUser(remote) && alt ? alt : remote;

  let text = "";
  let hasImage = false;
  if (type === "conversation") text = content.conversation || "";
  else if (type === "extendedTextMessage") text = content.extendedTextMessage?.text || "";
  else if (type === "imageMessage") {
    text = content.imageMessage?.caption || "";
    hasImage = true;
  } else if (type === "buttonsResponseMessage") text = content.buttonsResponseMessage?.selectedDisplayText || "";
  else if (type === "listResponseMessage") text = content.listResponseMessage?.title || "";
  else if (type === "templateButtonReplyMessage") text = content.templateButtonReplyMessage?.selectedDisplayText || "";
  else text = `(${key.fromMe ? "Enviaste" : "El cliente envió"} ${TYPE_LABEL[type] || `un mensaje de tipo ${type}`})`;
  if (!text && !hasImage) return null;

  const ts = Number(m.messageTimestamp || 0);
  return {
    jid,
    name: key.fromMe ? "" : m.pushName || "",
    messageId: key.id,
    fromMe: Boolean(key.fromMe),
    self: mine.includes(remote) || (alt && mine.includes(alt)) || false,
    text,
    hasImage,
    at: ts ? ts * 1000 : Date.now(),
  };
}

export async function downloadImage(rawMessage) {
  const content = normalizeMessageContent(rawMessage.message);
  const buf = await downloadMediaMessage({ ...rawMessage, message: content }, "buffer", {});
  return { data: Buffer.from(buf).toString("base64"), mediaType: content.imageMessage?.mimetype?.split(";")[0] || "image/jpeg" };
}

export function markRead(rawMessage) {
  sock?.readMessages([rawMessage.key]).catch(() => {});
}

// ---------- Envío ----------
// Los mensajes salen de uno en uno, con una pausa y "escribiendo..." para parecer una persona
// y no disparar los controles anti-spam de WhatsApp.
const sentIds = new Set();
export const wasSentByUs = (id) => sentIds.has(id);

let sendChain = Promise.resolve();
let lastSendAt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function remember(id) {
  if (!id) return;
  sentIds.add(id);
  if (sentIds.size > 5000) sentIds.delete(sentIds.values().next().value);
}

async function paced(jid, typingMs, fn) {
  const run = sendChain.then(async () => {
    if (!sock || state.estado !== "conectado") throw new Error("WhatsApp (QR) no está conectado");
    const gap = 1200 + Math.random() * 1800 - (Date.now() - lastSendAt);
    if (gap > 0) await sleep(gap);
    await sock.sendPresenceUpdate("composing", jid).catch(() => {});
    await sleep(Math.min(4000, typingMs));
    await sock.sendPresenceUpdate("paused", jid).catch(() => {});
    // El id se anota ANTES de enviar: Baileys avisa del mensaje propio antes de terminar sendMessage.
    const messageId = generateMessageIDV2(sock.user?.id);
    remember(messageId);
    const sent = await fn({ messageId });
    lastSendAt = Date.now();
    return sent;
  });
  sendChain = run.catch(() => {});
  return run;
}

/** reply: { type: "text", text } | { type: "image", file, caption } */
export async function sendReply(jid, reply) {
  if (reply.type === "text") {
    return paced(jid, 600 + reply.text.length * 25, (opts) => sock.sendMessage(jid, { text: reply.text }, opts));
  }
  const image = isUrl(reply.file) ? { url: reply.file } : await readFile("media", reply.file);
  if (!image) throw new Error(`No se encontró la foto ${reply.file}`);
  return paced(jid, 1000, (opts) => sock.sendMessage(jid, { image, caption: reply.caption || undefined, ...(isUrl(reply.file) ? {} : { mimetype: mimeOf(reply.file) }) }, opts));
}

/** "0412-555 1234", "+58 412 5551234" o un jid → jid de WhatsApp verificado (o error). */
export async function resolveNumber(input, defaultCountry = process.env.WA_DEFAULT_COUNTRY || "58") {
  const raw = String(input || "").trim();
  if (raw.includes("@")) return jidNormalizedUser(raw);
  let digits = raw.replace(/\D/g, "");
  if (!digits) throw new Error(`"${input}" no es un número de teléfono`);
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (!raw.startsWith("+") && digits.startsWith("0")) digits = defaultCountry + digits.slice(1); // 0412... → 58412...
  if (!sock || state.estado !== "conectado") throw new Error("WhatsApp (QR) no está conectado");
  const [found] = (await sock.onWhatsApp(digits)) || [];
  if (!found?.exists) throw new Error(`El número +${digits} no tiene WhatsApp`);
  return jidNormalizedUser(found.jid);
}

// Número legible a partir del jid ("584125551234@s.whatsapp.net" → "+584125551234").
export const phoneOf = (jid) => (/@s\.whatsapp\.net$/.test(jid) ? "+" + jid.split("@")[0] : "");
