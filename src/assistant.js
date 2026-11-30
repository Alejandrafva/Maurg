// Asistente personal del dueño (parecido a OpenClaw): le escribes en lenguaje normal
// —desde el chat "Mensajes para ti" de tu WhatsApp o desde la pestaña Asistente del panel—
// y él lee tus chats, te resume, manda mensajes y fotos, y pausa o reactiva la IA de ventas.
import { createMessage, textOf, CHAT_EFFORT } from "./claude.js";
import * as store from "./store.js";
import { TOOLS, runOwnerTool, MAX_COLD_PER_DAY } from "./owner-tools.js";

export const ASSISTANT_CHANNEL = "asistente";
const MAX_HISTORY = 20;

export const assistantConversation = () => store.getConversation(ASSISTANT_CHANNEL, "dueño", { name: "Asistente", botEnabled: true });

function buildSystem(settings) {
  const now = new Date().toLocaleString("es-VE", { timeZone: process.env.TZ_NEGOCIO || "America/Caracas", dateStyle: "full", timeStyle: "short" });
  return `Eres el asistente personal del dueño de "${settings.businessName}". Quien te escribe es el DUEÑO, no un cliente.
Hoy es ${now}.

Puedes ver los chats de WhatsApp, Instagram y Facebook del negocio, leerlos, resumirlos y mandar mensajes o fotos de productos en nombre del dueño con tus herramientas.

Cómo trabajar:
- Si te pide escribirle a alguien, redacta el mensaje con el tono del negocio (${settings.tone}) y envíalo con enviar_mensaje. Si te dio el texto exacto, mándalo tal cual.
- Si el nombre coincide con varios chats o no estás seguro de a quién es, pregunta antes de enviar.
- Antes de mandar el MISMO mensaje a más de 5 personas, muestra el texto y la lista y pide confirmación. Nunca hagas envíos masivos: WhatsApp bloquea los números que mandan spam (hay un límite de ${MAX_COLD_PER_DAY} mensajes al día a personas que nunca escribieron).
- Para precios y productos usa buscar_productos; nunca inventes precios.
- Cuando resumas chats, di quién espera respuesta y qué quiere.
- Responde corto, como en WhatsApp, sin tablas ni encabezados markdown.`;
}

/**
 * Procesa un mensaje del dueño y devuelve la respuesta del asistente (texto).
 * El historial se guarda en la conversación "asistente:dueño" (compartida entre WhatsApp y el panel).
 */
export async function handleOwnerMessage(text) {
  const conv = assistantConversation();
  const history = conv.messages.slice(-MAX_HISTORY);
  store.appendMessage(conv, "customer", text);

  const messages = [];
  for (const m of history) {
    const role = m.role === "customer" ? "user" : "assistant";
    if (messages.at(-1)?.role === role) messages.at(-1).content += "\n" + m.text;
    else messages.push({ role, content: m.text });
  }
  while (messages[0]?.role === "assistant") messages.shift();
  if (messages.at(-1)?.role === "user") messages.at(-1).content += "\n" + text;
  else messages.push({ role: "user", content: text });

  const system = [{ type: "text", text: buildSystem(store.getSettings()), cache_control: { type: "ephemeral" } }];
  let reply = null;
  for (let turn = 0; turn < 10; turn++) {
    const msg = await createMessage({ system, tools: TOOLS, messages, output_config: { effort: CHAT_EFFORT } });
    messages.push({ role: "assistant", content: msg.content });
    if (msg.stop_reason !== "tool_use") {
      reply = textOf(msg);
      break;
    }
    const results = [];
    for (const block of msg.content) {
      if (block.type !== "tool_use") continue;
      try {
        results.push({ type: "tool_result", tool_use_id: block.id, content: await runOwnerTool(block.name, block.input) });
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: block.id, content: String(e.message || e), is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }
  if (reply === null) reply = "No logré terminarlo. ¿Me lo pides de forma más concreta?";
  reply ||= "Listo ✅";
  store.appendMessage(conv, "assistant", reply);
  return reply;
}

export function resetAssistant() {
  store.updateConversation(assistantConversation().key, { messages: [] });
}
