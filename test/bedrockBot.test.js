"use strict";
// End-to-end tests for the Bedrock adapter against a local in-process
// bedrock-protocol server (pure-JS RakNet, no network needed).
const test = require("node:test");
const assert = require("node:assert");
const { Server } = require("bedrock-protocol/src/server");
const { createBedrockBot, pingBedrock } = require("../bedrockBot");
const { classifyDisconnect } = require("../connectionManager");

const PORT = 29310;
const VERSION = "1.26.60";

function startServer(onClient) {
  const server = new Server({
    host: "127.0.0.1", port: PORT, version: VERSION, offline: true,
    raknetBackend: "jsp-raknet", maxPlayers: 5, motd: { motd: "Test MOTD", levelName: "world" },
  });
  server.listen();
  server.on("connect", (client) => onClient && onClient(client));
  return server;
}
const once = (em, ev, ms = 15000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout waiting for ${ev}`)), ms);
    em.once(ev, (...a) => { clearTimeout(t); res(a); });
  });

test("Bedrock disconnect reasons are classified", () => {
  assert.strictEqual(classifyDisconnect("disconnectionScreen.notAuthenticated"), "auth");
  assert.strictEqual(classifyDisconnect("disconnectionScreen.serverFull"), "rejected");
  assert.strictEqual(classifyDisconnect("disconnectionScreen.notAllowed"), "whitelist");
  assert.strictEqual(classifyDisconnect("ETIMEDOUT: no answer over UDP"), "network");
});

test("ping + login + spawn + chat/command + clean end", async () => {
  const got = { text: [], cmd: [] };
  const server = startServer((client) => {
    client.on("join", () => setTimeout(() => client.write("play_status", { status: "player_spawn" }), 300));
    client.on("text", (p) => got.text.push(p.message));
    client.on("command_request", (p) => got.cmd.push(p.command));
  });
  try {
    await new Promise((r) => setTimeout(r, 500));
    const ad = await pingBedrock("127.0.0.1", PORT, 4000);
    assert.strictEqual(ad.motd, "Test MOTD");
    assert.strictEqual(ad.version, VERSION);

    const bot = createBedrockBot({ host: "127.0.0.1", port: PORT, username: "TestBot", offline: true });
    await once(bot, "spawn");
    assert.strictEqual(bot.isBedrock, true);
    assert.strictEqual(bot.version, VERSION);
    assert.ok(bot._client, "exposes _client for the idle watchdog");

    bot.entity = { position: { x: 0, y: 0, z: 0 } }; // normally set by start_game
    bot.chat("hello");
    bot.chat("/list");
    await new Promise((r) => setTimeout(r, 800));
    assert.deepStrictEqual(got.text, ["hello"]);
    assert.deepStrictEqual(got.cmd, ["/list"]);

    const ended = once(bot, "end");
    bot.end("test over");
    await ended;
    bot.end("again"); // idempotent, must not throw or double-emit
  } finally {
    try { server.close(); } catch (_) {}
  }
});

test("unreachable server -> one clear error then end (manager can retry)", async () => {
  const bot = createBedrockBot({ host: "127.0.0.1", port: 29399, username: "TestBot", offline: true });
  const events = [];
  bot.on("error", (e) => events.push(["error", e.message]));
  bot.on("end", () => events.push(["end"]));
  await once(bot, "end", 20000);
  assert.strictEqual(events[0][0], "error");
  assert.match(events[0][1], /ETIMEDOUT/);
  assert.strictEqual(events.filter((e) => e[0] === "end").length, 1);
});
