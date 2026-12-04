"use strict";

/**
 * bedrockBot.js - Minecraft BEDROCK Edition client that quacks like a mineflayer bot.
 *
 * Why this exists: mineflayer only speaks Java Edition (TCP). Bedrock servers
 * (default port 19132) speak RakNet over UDP, so a mineflayer bot pointed at
 * them can never connect - it just gets "connection refused"/timeouts forever.
 *
 * This adapter exposes the small slice of the mineflayer API that
 * connectionManager.js and index.js rely on (spawn / kicked / end / error
 * events, chat(), end(), quit(), entity, version, _client) on top of
 * bedrock-protocol, so the existing reconnect / watchdog logic is reused as-is.
 *
 * It deliberately imports bedrock-protocol's internal modules instead of its
 * top-level entry point. The top-level entry hard-requires the native
 * "raknet-native" addon, which needs a compiler/prebuild and breaks
 * `npm install` on many hosts. We use the pure-JavaScript "jsp-raknet"
 * backend instead, so nothing native is needed.
 */

const { EventEmitter } = require("events");
const dns = require("dns").promises;

const RAKNET_BACKEND = "jsp-raknet";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

let _lib = null;
function lib() {
  if (_lib) return _lib;
  // Internal paths: bedrock-protocol is pinned to an exact version in package.json.
  const { Client } = require("bedrock-protocol/src/client");
  const initRaknet = require("bedrock-protocol/src/rak");
  const Options = require("bedrock-protocol/src/options");
  const advertisement = require("bedrock-protocol/src/server/advertisement");
  _lib = { Client, initRaknet, Options, advertisement };
  return _lib;
}

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

/** RakNet "unconnected ping" -> server advertisement (motd, version, players...). */
async function pingBedrock(host, port, timeoutMs = 6000) {
  const { initRaknet, advertisement } = lib();
  const { RakClient } = initRaknet(RAKNET_BACKEND);
  const con = new RakClient({ host, port });
  try {
    const raw = await withTimeout(con.ping(timeoutMs), timeoutMs + 500, "Bedrock ping");
    return advertisement.fromServerName(raw);
  } finally {
    try { con.close(); } catch (_) { /* already closed */ }
  }
}

/** Pick the protocol version to speak: the server's own if we support it. */
function pickVersion(ad, wanted) {
  const { Options } = lib();
  if (wanted) {
    if (!Options.Versions[wanted]) {
      throw new Error(
        `Configured Bedrock version "${wanted}" is not supported by bedrock-protocol. ` +
        `Supported: ${Object.keys(Options.Versions).slice(0, 8).join(", ")} ...`,
      );
    }
    return { version: wanted, note: "from settings.json" };
  }
  const adVersion = ad && ad.version ? String(ad.version).split(".").slice(0, 3).join(".") : "";
  if (adVersion && Options.Versions[adVersion]) return { version: adVersion, note: "matches server" };
  return {
    version: Options.CURRENT_VERSION,
    note: adVersion
      ? `server runs ${adVersion}, which this library does not know yet - trying ${Options.CURRENT_VERSION}; ` +
        "if you get 'Outdated client/server', run `npm update bedrock-protocol minecraft-data`"
      : "server version unknown",
  };
}

function flattenText(p) {
  // Turn a Bedrock `text` packet into one readable string.
  let msg = p.message == null ? "" : String(p.message);
  if (Array.isArray(p.parameters) && p.parameters.length) {
    p.parameters.forEach((v, i) => { msg = msg.split(`%${i + 1}$s`).join(v); });
    msg = msg.replace(/%s/g, () => String(p.parameters.shift() ?? ""));
  }
  msg = msg.replace(/§./g, ""); // strip colour codes
  if (p.source_name && (p.type === "chat" || p.type === "whisper" || p.type === "announcement")) {
    return `<${p.source_name}> ${msg}`;
  }
  return msg;
}

class BedrockBot extends EventEmitter {
  /**
   * @param {object} o
   *  host, port, username, offline (bool), version (optional string),
   *  profilesFolder, connectTimeoutMs, log(msg)
   */
  constructor(o) {
    super();
    this.isBedrock = true;
    this.username = o.username;
    this.version = null;
    this.entity = null;
    this.health = 20;
    this.food = 20;
    this.game = {};
    this._client = null;
    this._o = o;
    this._ended = false;
    this._timers = new Set();
    this.setMaxListeners(100);
    // An 'error' event with no listener would throw; the manager adds its own,
    // this keeps us safe in the gap and for stand-alone use.
    this.on("error", () => {});
    this._start().catch((e) => this._fail(e));
  }

  _log(m) { try { this._o.log && this._o.log(m); } catch (_) { /* logging must never throw */ } }

  _fail(err) {
    if (this._ended) return;
    this.emit("error", err instanceof Error ? err : new Error(String(err)));
    // Give the manager's error handler a tick, then finish the session.
    setTimeout(() => this._finish(String((err && err.message) || err)), 0);
  }

  _finish(reason) {
    if (this._ended) return;
    this._ended = true;
    for (const t of this._timers) clearInterval(t);
    this._timers.clear();
    this.emit("end", reason || "closed");
  }

  async _start() {
    const o = this._o;
    const { Client, Options } = lib();

    // 1. DNS - the most common "can't connect" cause is a typo in the address.
    try {
      const r = await withTimeout(dns.lookup(o.host), 8000, "DNS lookup");
      this._log(`[Bedrock] DNS ${o.host} -> ${r.address}`);
    } catch (e) {
      throw new Error(`ENOTFOUND: cannot resolve "${o.host}" (${e.message}). Check the server address.`);
    }
    if (this._ended) return;

    // 2. RakNet ping - tells us the server is up, that UDP gets through, and its version.
    let ad = null;
    try {
      ad = await pingBedrock(o.host, o.port, 6000);
      this._log(
        `[Bedrock] Server answered: "${ad.motd}" / "${ad.levelName}", version ${ad.version}, ` +
        `players ${ad.playersOnline}/${ad.playersMax}`,
      );
    } catch (e) {
      throw new Error(
        `ETIMEDOUT: no answer from ${o.host}:${o.port} over UDP (${e.message}). The server is offline/starting, ` +
        "or this is not a Bedrock server/port (Java servers use TCP - set server.edition to \"java\"), " +
        "or UDP is blocked.",
      );
    }
    if (this._ended) return;

    // 3. Version
    const { version, note } = pickVersion(ad, o.version);
    this.version = version;
    this._log(`[Bedrock] Using protocol ${version} (${note})`);

    // 4. Client (pure-JS RakNet; native addon not required)
    const client = new Client({
      host: o.host,
      port: o.port,
      version,
      username: o.username,
      offline: o.offline !== false,
      profilesFolder: o.profilesFolder,
      raknetBackend: RAKNET_BACKEND,
      useRaknetWorkers: false,
      connectTimeout: o.connectTimeoutMs || 15000,
      skipPing: true,
      followPort: false,
      conLog: null,
      delayedInit: true,
      onMsaCode: (code) => {
        this._log(
          `[Bedrock] MICROSOFT LOGIN REQUIRED: open ${code.verification_uri} and enter code ${code.user_code}`,
        );
        this.emit("msaCode", code);
      },
    });
    this._client = client;
    this._wire(client);
    client.init(); // emits connect_allowed
    this._connect(client);
  }

  // Same handshake sequence as bedrock-protocol's createClient().connect().
  _connect(client) {
    client.connect();

    client.on("network_stack_latency", (packet) => {
      if (packet.needs_response) {
        client.queue("network_stack_latency", { timestamp: packet.timestamp, needs_response: false });
      }
    });

    client.once("resource_packs_info", () => {
      client.write("resource_pack_client_response", {
        response_status: "completed",
        response_status_name: "resourcepackstackfinished",
        resourcepackids: [],
      });
    });
    client.once("resource_pack_stack", () => {
      client.write("resource_pack_client_response", {
        response_status: "completed",
        response_status_name: "resourcepackstackfinished",
        resourcepackids: [],
      });
    });

    client.queue("client_cache_status", { enabled: false });

    if (client.versionLessThanOrEqualTo("1.20.80")) {
      client.queue("tick_sync", { request_time: BigInt(Date.now()), response_time: 0n });
    }

    setTimeout(() => {
      if (!this._ended) client.queue("request_chunk_radius", { chunk_radius: 4 });
    }, 500);

    if (client.versionLessThanOrEqualTo("1.20.80")) {
      client.tick = 0n;
      client.once("spawn", () => {
        const iv = setInterval(() => {
          try {
            client.queue("tick_sync", { request_time: client.tick, response_time: 0n });
            client.tick += 10n;
          } catch (_) { /* socket gone */ }
        }, 500);
        this._timers.add(iv);
      });
      client.on("tick_sync", (p) => { client.tick = p.response_time; });
    }
  }

  _wire(client) {
    client.on("start_game", (p) => {
      const pos = p.player_position || { x: 0, y: 0, z: 0 };
      this.entity = { position: { x: pos.x, y: pos.y, z: pos.z }, id: client.entityId };
      this.game = { gameMode: p.player_gamemode, dimension: p.dimension };
    });
    client.on("move_player", (p) => {
      if (this.entity && p.runtime_id != null && String(p.runtime_id) === String(client.entityId) && p.position) {
        this.entity.position = { x: p.position.x, y: p.position.y, z: p.position.z };
      }
    });
    client.on("respawn", (p) => {
      if (this.entity && p.position) this.entity.position = { x: p.position.x, y: p.position.y, z: p.position.z };
    });
    client.on("spawn", () => {
      if (this._ended) return;
      // Spawn is a good moment for the server to know we're alive: nothing else needed.
      this.emit("spawn");
    });
    client.on("text", (p) => {
      let str;
      try { str = flattenText(p); } catch (_) { return; }
      if (!str) return;
      this.emit("messagestr", str, p.type);
      if ((p.type === "chat" || p.type === "whisper") && p.source_name && p.source_name !== this.username) {
        this.emit("chat", p.source_name, String(p.message || ""));
      }
    });
    client.on("kick", (packet) => {
      const reason = (packet && (packet.message || packet.reason)) || "disconnected by server";
      this.emit("kicked", String(reason), true);
    });
    client.on("error", (e) => {
      this.emit("error", e instanceof Error ? e : new Error(String(e)));
    });
    client.on("close", () => this._finish("connection closed"));
  }

  // ---- mineflayer-compatible surface ----

  loadPlugin() { /* mineflayer plugins (pathfinder...) do not apply to Bedrock */ }

  chat(message) {
    const c = this._client;
    if (!c || this._ended || !this.entity) return;
    const msg = String(message);
    if (msg.startsWith("/")) {
      c.queue("command_request", {
        command: msg,
        origin: { type: "player", uuid: ZERO_UUID, request_id: "", player_entity_id: 0n },
        internal: false,
        version: "latest",
      });
    } else {
      c.queue("text", {
        needs_translation: false,
        category: "authored",
        type: "chat",
        source_name: this.username,
        message: msg,
        xuid: "",
        platform_chat_id: "",
        has_filtered_message: false,
      });
    }
  }

  swingArm() {
    const c = this._client;
    if (!c || this._ended || c.entityId == null) return;
    c.queue("animate", {
      action_id: "swing_arm",
      runtime_entity_id: c.entityId,
      data: 0,
      has_swing_source: false,
      hand: "main_hand",
    });
  }

  // Not meaningful on Bedrock; kept so shared code can call them safely.
  setQuickBarSlot() {}
  setControlState() {}
  look() {}

  end(reason = "bot ended") {
    if (this._ended) return;
    const c = this._client;
    try { if (c) c.disconnect(String(reason)); } catch (_) { /* not connected yet */ }
    try { if (c) c.close(); } catch (_) { /* already closed */ }
    this._finish(String(reason));
  }

  quit(reason) { this.end(reason || "quit"); }
}

function createBedrockBot(options) {
  return new BedrockBot(options);
}

module.exports = { createBedrockBot, pingBedrock, BedrockBot, RAKNET_BACKEND };
