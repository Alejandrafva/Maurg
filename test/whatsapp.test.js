import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import readline from "node:readline";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vendedor-wa-test-"));
process.env.WA_MAX_NUEVOS_DIA = "1";
const store = await import("../src/store.js");
const { parseWaMessage, phoneOf } = await import("../src/channels/waqr.js");
const { findChats, runOwnerTool } = await import("../src/owner-tools.js");

const msg = (key, message, extra = {}) => ({ key: { id: "ID" + Math.random(), fromMe: false, ...key }, message, messageTimestamp: 1_790_000_000, ...extra });

test("parseWaMessage: textos, fotos y chats que se ignoran", () => {
  const t = parseWaMessage(msg({ remoteJid: "584125551234@s.whatsapp.net" }, { conversation: "Hola, ¿precio?" }, { pushName: "María" }));
  assert.equal(t.jid, "584125551234@s.whatsapp.net");
  assert.equal(t.text, "Hola, ¿precio?");
  assert.equal(t.name, "María");
  assert.equal(t.at, 1_790_000_000_000);
  assert.equal(phoneOf(t.jid), "+584125551234");

  const img = parseWaMessage(msg({ remoteJid: "584125551234@s.whatsapp.net" }, { imageMessage: { caption: "¿tienen esta?" } }));
  assert.deepEqual([img.hasImage, img.text], [true, "¿tienen esta?"]);

  const audio = parseWaMessage(msg({ remoteJid: "584125551234@s.whatsapp.net" }, { audioMessage: {} }));
  assert.match(audio.text, /nota de voz/);

  // Grupos, estados y reacciones no se procesan
  assert.equal(parseWaMessage(msg({ remoteJid: "1203630@g.us" }, { conversation: "hola grupo" })), null);
  assert.equal(parseWaMessage(msg({ remoteJid: "status@broadcast" }, { conversation: "estado" })), null);
  assert.equal(parseWaMessage(msg({ remoteJid: "584125551234@s.whatsapp.net" }, { reactionMessage: { text: "👍" } })), null);
});

test("parseWaMessage: usa el número real cuando WhatsApp manda un LID, y reconoce tu propio chat", () => {
  const lid = parseWaMessage(msg({ remoteJid: "123456789@lid", remoteJidAlt: "584145550000@s.whatsapp.net" }, { extendedTextMessage: { text: "buenas" } }));
  assert.equal(lid.jid, "584145550000@s.whatsapp.net");

  const self = parseWaMessage(msg({ remoteJid: "999@lid", fromMe: true }, { conversation: "¿quién me escribió?" }), ["584120000000@s.whatsapp.net", "999@lid"]);
  assert.equal(self.self, true);
  assert.equal(self.fromMe, true);
});

test("importHistory: chats viejos llegan con la IA pausada y sin duplicados", () => {
  const items = [
    { jid: "58412111@s.whatsapp.net", name: "Ana", messageId: "a1", fromMe: false, text: "hola", hasImage: false, at: 1000 },
    { jid: "58412111@s.whatsapp.net", name: "", messageId: "a2", fromMe: true, text: "hola Ana", hasImage: false, at: 2000 },
    { jid: "58412222@s.whatsapp.net", name: "Beto", messageId: "b1", fromMe: false, text: "", hasImage: true, at: 1500 },
  ];
  assert.equal(store.importHistory("whatsappqr", items), 2);
  const ana = store.getConversationByKey("whatsappqr:58412111@s.whatsapp.net");
  assert.equal(ana.botEnabled, false);
  assert.equal(ana.name, "Ana");
  assert.deepEqual(ana.messages.map((m) => m.role), ["customer", "owner"]);
  assert.equal(ana.updatedAt, 2000);
  assert.equal(store.getConversationByKey("whatsappqr:58412222@s.whatsapp.net").messages[0].text, "[foto]");
  assert.equal(store.importHistory("whatsappqr", items), 0); // repetido: no se duplica
  assert.equal(ana.messages.length, 2);
});

test("herramientas del dueño: buscar, leer, pausar y límite de mensajes a desconocidos", async () => {
  const c1 = store.getConversation("prueba", "carla", { name: "Carla Pérez" });
  store.appendMessage(c1, "customer", "¿Tienen sillas de barra?");
  const c2 = store.getConversation("prueba", "luis", { name: "Luis" });
  const c3 = store.getConversation("prueba", "pedro", { name: "Pedro" });

  assert.deepEqual(findChats("carla").map((c) => c.key), ["prueba:carla"]);
  assert.deepEqual(findChats("0412-111").map((c) => c.key), []); // muy corto para ser número: busca por nombre
  assert.deepEqual(findChats("+58 412 111").map((c) => c.key), ["whatsappqr:58412111@s.whatsapp.net"]);

  assert.match(await runOwnerTool("leer_chat", { chat: "Carla" }), /Cliente: ¿Tienen sillas de barra\?/);
  assert.match(await runOwnerTool("ver_chats", {}), /Ana/);

  await runOwnerTool("pausar_ia", { chat: "Carla", pausar: true });
  assert.equal(c1.botEnabled, false);

  // Carla ya escribió: no cuenta para el límite. Luis y Pedro nunca escribieron: solo 1 por día.
  assert.match(await runOwnerTool("enviar_mensaje", { para: "Carla", texto: "¡Sí! Te mando fotos" }), /Enviado/);
  assert.match(await runOwnerTool("enviar_mensaje", { para: "Luis", texto: "Hola Luis" }), /Primer mensaje/);
  await assert.rejects(runOwnerTool("enviar_mensaje", { para: "Pedro", texto: "Hola Pedro" }), /límite de 1 mensajes por día/);
  assert.equal(c2.messages.at(-1).role, "owner");
  assert.equal(c3.messages.length, 0);

  await assert.rejects(runOwnerTool("leer_chat", { chat: "nadie-existe" }), /No encontré/);
});

test("servidor MCP: lista y ejecuta las herramientas a través de la API del panel", async (t) => {
  const calls = [];
  const api = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ url: req.url, auth: req.headers.authorization, body: body && JSON.parse(body) });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/tools") return res.end(JSON.stringify([{ name: "ver_chats", description: "Lista chats", input_schema: { type: "object", properties: {} } }]));
      if (req.url === "/api/tools/ver_chats") return res.end(JSON.stringify({ result: "- Ana · +58412111" }));
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Herramienta desconocida" }));
    });
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  t.after(() => api.close());

  const child = spawn(process.execPath, ["mcp/whatsapp-mcp.js"], {
    env: { ...process.env, VENDEDOR_URL: `http://127.0.0.1:${api.address().port}`, VENDEDOR_PASSWORD: "secreta" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => child.kill());
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const rpc = async (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return JSON.parse((await lines.next()).value);
  };

  const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.result.capabilities.tools !== undefined, true);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const list = await rpc(2, "tools/list", {});
  assert.deepEqual(list.result.tools.map((x) => x.name), ["ver_chats"]);
  assert.equal(list.result.tools[0].inputSchema.type, "object");

  const call = await rpc(3, "tools/call", { name: "ver_chats", arguments: { cantidad: 5 } });
  assert.equal(call.result.content[0].text, "- Ana · +58412111");
  assert.deepEqual(calls.at(-1).body, { cantidad: 5 });
  assert.equal(calls.at(-1).auth, "Basic " + Buffer.from("admin:secreta").toString("base64"));

  const bad = await rpc(4, "tools/call", { name: "borrar_todo", arguments: {} });
  assert.equal(bad.result.isError, true);
});
