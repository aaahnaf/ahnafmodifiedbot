# 🤖 Slobos & Mr. Juice Aternos 24/7 Hosting Bot

A Minecraft bot that helps keep an Aternos server online 24/7 by automatically joining it using a Mineflayer-based bot. Perfect for SMPs or small multiplayer servers that shut down when no players are online.

---

## ✨ Features
*   ✅ **Auto-Connect**: Automatically joins your server.
*   ✅ **Infinite Uptime**: Prevents AFK kicks and server shutdowns.
*   ✅ **Smart Reconnect**: Automatically reconnects if the internet drops or server restarts.
*   ✅ **Render-Ready**: Includes "Self-Ping" to run 24/7 for FREE on Render.com.
*   ✅ **Plugin Support**: Compatible with Paper/Spigot/Bukkit (auto-auth included).

---

## 🛠️ Requirements
*   **GitHub Account**
*   **Aternos Server**
*   **Render Account** (for 24/7 hosting)
*   **Common Sense!** 🧠        

---

## 🚀 Setup Guide

We have made setup super easy! Check out the guide below:

[**Detailed Google Doc Guide**](https://docs.google.com/document/d/1Fl0dRzP6O30ehp5-QcaB11IobF8I1JJhKUipzCWiCYA/edit?tab=t.0).

---

## 🛡️ Reliability design (v2.3)
*   **Supervisor**: `index.js` starts a tiny parent process that restarts the bot if it crashes, runs out of memory, or its event loop hangs (heartbeat check). Set `NO_SUPERVISOR=1` to disable.
*   **Connection manager**: one bot at a time, one retry timer, exponential backoff + jitter, throttle handling.
*   **Dead-connection detection**: 90s with no packets (`utils.idle-timeout`) forces a reconnect; sockets are hard-closed so nothing leaks.
*   **Self-healing watchdog**: every 15s checks the manager is not stuck (lost timer, orphaned attempt) and forces recovery.
*   **Flapping protection**: join-then-kick loops grow the backoff instead of hammering the server.
*   **Memory guard**: worker is recycled automatically if heap stays above 450 MB.
*   Run `npm test` for the lifecycle tests.

---

## 🪨 Java vs Bedrock (read this if the bot "can't connect")

The bot supports **both** editions. They use different protocols, so the bot must talk the same one as your server:

| Edition | Protocol | Typical port | `settings.json` |
|---|---|---|---|
| Java | TCP | 25565 | `"edition": "java"` |
| Bedrock | UDP (RakNet) | **19132** | `"edition": "bedrock"` |

*   **Java without a port:** leave `"port": ""` blank. The bot then uses 25565 and follows the server's DNS SRV record, exactly like the normal Minecraft client (works for Falix-style `name.falix.gg` addresses). Only set a port if your host gives you one.
*   `"edition": "auto"` probes the server as both and picks whichever answers.
*   Port **19132 is Bedrock's default**. Pointing the Java client (mineflayer) at it can never work: it will just fail forever.
*   Bedrock mode keeps the connection alive with chat messages and arm swings. Pathfinding, circle-walk, combat and beds are Java-only.
*   If the Bedrock server has `online-mode=true` (the default) the bot is kicked with *notAuthenticated*. Either set `online-mode=false` in the server's `server.properties`, or set `"bot-account": {"type": "microsoft"}`: the log then shows a code to enter at microsoft.com/link, and the login is cached in `auth-cache/`.
*   Optional: `server."bedrock-version"` forces a Bedrock protocol version (e.g. `"1.21.50"`).
*   Install problems? The project ships an `.npmrc` (`ignore-scripts=true`) so the optional native RakNet addon is never compiled; the pure-JS backend is used.

---

## ⚙️ Usage
*   **Start**: Just turn on your Aternos server. The bot will join automatically.
*   **Status**: Visit the Render URL to see a status dashboard.
*   **Chat**: The bot logs chat to the console.

---

## ⚠️ Disclaimer
This project is not affiliated with Aternos, Mojang, or Microsoft. Use at your own risk. Misuse may violate platform terms of service. This bot does not bypass Aternos queue limits; it only keeps the server active once it is online.

---

## ❤️ Credits
*   **Slobos (Discord: sloboscc)** — Original creator & idea. (The GOAT 🐐)
*   **Mr.Juice (Discord: Mr.Juice3046)** — Updates, Guide, & Maintenance.

**License**: MIT License
