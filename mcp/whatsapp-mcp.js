#!/usr/bin/env node
// Servidor MCP: le da a Claude (Claude Desktop, Claude Code u otro cliente MCP) las herramientas
// del dueño de tu Vendedor IA: ver chats, leerlos, mandar mensajes y fotos, pausar la IA...
//
// No guarda nada ni habla con WhatsApp directamente: llama a la API de tu servidor
// (el mismo panel), con tu usuario "admin" y tu ADMIN_PASSWORD.
//
// Uso (Claude Code):
//   claude mcp add whatsapp --env VENDEDOR_URL=https://tu-servidor.onrender.com --env VENDEDOR_PASSWORD=tu-clave -- node mcp/whatsapp-mcp.js
//
// Uso (Claude Desktop, archivo claude_desktop_config.json):
//   { "mcpServers": { "whatsapp": { "command": "node", "args": ["C:/ruta/al/proyecto/mcp/whatsapp-mcp.js"],
//       "env": { "VENDEDOR_URL": "https://tu-servidor.onrender.com", "VENDEDOR_PASSWORD": "tu-clave" } } } }
import readline from "node:readline";

const BASE = (process.env.VENDEDOR_URL || "http://localhost:3000").replace(/\/$/, "");
const PASSWORD = process.env.VENDEDOR_PASSWORD || process.env.ADMIN_PASSWORD || "";
const AUTH = PASSWORD ? { Authorization: "Basic " + Buffer.from(`admin:${PASSWORD}`).toString("base64") } : {};

async function callApi(path, body) {
  const res = await fetch(BASE + "/api" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...AUTH, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text.slice(0, 300) };
  }
  if (res.status === 401) throw new Error("Contraseña incorrecta: revisa VENDEDOR_PASSWORD (es la ADMIN_PASSWORD del panel).");
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

async function handle(msg) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "vendedor-ia-whatsapp", version: "1.0.0" },
        instructions:
          "Herramientas para ver y responder los chats de WhatsApp, Instagram y Facebook del negocio. Antes de mandar mensajes a varias personas, confirma con el usuario. No hagas envíos masivos.",
      });
    case "ping":
      return reply(id, {});
    case "tools/list": {
      const tools = await callApi("/tools");
      return reply(id, { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) });
    }
    case "tools/call":
      try {
        const { result } = await callApi(`/tools/${encodeURIComponent(params.name)}`, params.arguments || {});
        return reply(id, { content: [{ type: "text", text: String(result) }] });
      } catch (e) {
        return reply(id, { content: [{ type: "text", text: `⚠️ ${e.message}` }], isError: true });
      }
    default:
      if (id !== undefined) return fail(id, -32601, `Método no soportado: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, "JSON inválido");
  }
  handle(msg).catch((e) => msg.id !== undefined && fail(msg.id, -32603, e.message));
});
console.error(`[whatsapp-mcp] usando ${BASE}`);
