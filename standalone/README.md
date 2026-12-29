# DiscordGram — Standalone Daemon (Termux / Linux / Raspberry Pi)

A lightweight, 100% outbound, native Node.js bridge connecting **Discord channels** and **Telegram supergroup forum topics**.  
**This implementation replaces the one that relies on Cloudflare**  

Actually, im running the gateway on my Xiaomi old phone. No noises when i sleep (like on raspberry or mini pc) and no cloudflare or limits.

---

## 1. Network & Security Architecture

* **Zero Open Incoming Ports**:
  * **Discord**: Connects via outbound client WebSocket to `wss://gateway.discord.gg`.
  * **Telegram**: Connects via outbound **Long Polling** (`getUpdates`).
* **Zero Exposure**: No open ports, no port forwarding on the router, no public IP required, and no reverse proxy or tunnels (Cloudflare Tunnel, ngrok, etc.).
* **Zero Cloud Quotas / Limits**: Runs natively in local RAM (~40–55 MB), eliminating Cloudflare Durable Objects storage writes, request limits, and duration limits.
* **Zero npm runtime dependencies**: Runs purely on Node.js 20+ native APIs (`globalThis.WebSocket`, `fetch`, `fs`, `path`).

---

## 2. Android / Xiaomi Termux Setup & Battery Optimizations

To keep Termux running 24/7 without being killed by Android or MIUI/HyperOS power management:

### A. Apply via ADB (from connected PC)
```bash
# Whitelist Termux from Android battery optimizations (Doze mode)
adb shell dumpsys deviceidle whitelist +com.termux

# Allow Termux to run continuously in background
adb shell cmd appops set com.termux RUN_IN_BACKGROUND allow
adb shell cmd appops set com.termux RUN_ANY_IN_BACKGROUND allow

# Disable phantom process monitoring (for Android 12+)
adb shell "/system/bin/device_config put activity_manager max_phantom_processes 2147483647" 2>/dev/null || true
adb shell "settings put global settings_enable_monitor_phantom_procs false" 2>/dev/null || true
```

### B. In Android Settings (on the Xiaomi phone)
1. **Apps > Manage Apps > Termux**:
   * **Battery Saver**: Set to *No restrictions*.
   * **Autostart**: Turn *ON*.
2. **Recent Apps Screen**: Long press or pull down on the Termux card and tap the **Lock 🔒 icon** so it is never cleared by "Clean RAM".
3. **In Termux terminal**: Run `termux-wake-lock` (adds a persistent notification keeping the CPU awake).

---

## 3. Installation Guide

### Step 1: Install Node.js, Git, and PM2
Open Termux (or a Linux / Raspberry Pi terminal) and run:
```bash
pkg update && pkg install -y nodejs-lts git
npm install -g pm2
```

### Step 2: Set up DiscordGram
```bash
mkdir -p ~/discordgram
cd ~/discordgram

# Copy server.js and config.example.json here
cp config.example.json config.json
```

### Step 3: Configure `config.json`
Edit `config.json` (`nano config.json`):
```json
{
  "DISCORD_BOT_TOKEN": "your_discord_bot_token",
  "TELEGRAM_BOT_TOKEN": "your_telegram_bot_token",
  "DEFAULT_TELEGRAM_CHAT_ID": -1001234567890,
  "DISCORD_GUILD_ID": "your_discord_guild_id",
  "AUTO_CREATE_TOPICS": true,
  "channels": {
    "1521481806979797142": {
      "chatId": -1001234567890,
      "threadId": 3,
      "name": "general-español"
    }
  }
}
```

---

## 4. Process Management with PM2

PM2 ensures the bridge runs continuously, restarts automatically if an unhandled network error occurs, and resumes after reboot.

```bash
# Start the bridge
pm2 start ~/discordgram/server.js --name discordgram

# Save PM2 process list to persist across restarts
pm2 save

# Automatically restore PM2 processes whenever Termux opens:
echo 'pm2 resurrect 2>/dev/null' >> ~/.bashrc
```

### Useful Management Commands
| Action | Command |
| :--- | :--- |
| **Check Status & RAM** | `pm2 status` |
| **View Live Logs** | `pm2 logs discordgram` |
| **View Last 50 Logs** | `pm2 logs discordgram --lines 50 --nostream` |
| **Restart Bridge** | `pm2 restart discordgram` |
| **Stop Bridge** | `pm2 stop discordgram` |
| **Monitor CPU / Memory** | `pm2 monit` |

---

## 5. Managing Channel Mappings

Channel links are saved automatically in `channels.json`.

### Option A: Via Telegram (Admins only)
Inside any Telegram forum topic:
* **Link topic to Discord channel**:
  ```text
  /sync <DISCORD_CHANNEL_ID>
  ```
* **Unlink topic**:
  ```text
  /unlink
  ```
* **Check status**:
  ```text
  /status
  ```

### Option B: Automatic Topic Creation
When `"AUTO_CREATE_TOPICS": true`, whenever a new public text channel is created on Discord, DiscordGram automatically creates a matching forum topic in the Telegram supergroup and links them.

---

## 6. Features

### Owner-only control
Only **you** can manage the bridge. Telegram admin commands require `OWNER_TELEGRAM_ID` (or `ADMIN_*` lists) and the Discord `/panel` requires `OWNER_DISCORD_ID`.
`OWNER_DISCORD_ID` **must be a string** (`"123..."`) because Discord ids are too large for a JSON number. Anyone else gets "Access Denied". Without an owner configured, management is disabled.

> The bot must be invited to your server with the `applications.commands` scope so the slash commands can be registered (they are registered automatically on start).

### Attachments
Discord attachments are downloaded in RAM and uploaded natively to Telegram (no Discord CDN urls). Several attachments are sent as one album (photos/videos together, audios together, files together; max 10 per album). The message text becomes the caption. If a file is over ~45 MB or the upload fails, only that file falls back to a link.

### Mentions
* Discord → Telegram: `<@123>` becomes the user's **name** (`@Name`), `<@&role>` and `<#channel>` become their names. If the user has linked their accounts, the real Telegram `@username` is used so they get notified.
* Telegram → Discord: `@username` of a linked user becomes a real Discord mention. `@everyone`/`@here`/roles written in Telegram never ping anyone.

### Discord formatting → Telegram
| Discord | Telegram |
| :--- | :--- |
| `# H1` | **bold + underline** |
| `## H2`, `### H3` | **bold** |
| `-# subtext` | *italic* |
| `**b**` `*i*` `_i_` `__u__` `~~s~~` `\|\|spoiler\|\|` | bold, italic, underline, strikethrough, spoiler |
| `` `code` `` and code blocks | monospace / `<pre>` with language |
| `> quote` and `>>> quote` | blockquote |
| `- item` | `• item` |
| `[text](url)` | link |
| `<:emoji:id>` / `<t:unix>` | `:emoji:` / UTC date |

If Telegram rejects a message's markup, it is resent as plain text.

### Exclusions
Excluded channels/topics are not forwarded in either direction and are never auto-created.
* Telegram (owner): `/exclude` inside a topic · `/exclude <DISCORD_CHANNEL_ID>` · `/include [id]` · `/excluded`
* Discord (owner): the `/panel` below

### One-way channels (e.g. announcements)
Each linked channel has a direction: **both** (default), **dc2tg** (Discord ➔ Telegram only: anything written in the Telegram topic is ignored, so nobody can post into a Discord announcements channel) or **tg2dc**.
* Telegram (owner): `/readonly` inside the topic (= dc2tg), or `/direction both|dc2tg|tg2dc`; `/channels` marks one-way channels.
* Discord (owner): `/panel` → pick the channel → "Direction" menu.

### Discord panel (`/panel`)
An ephemeral (only you see it) interactive view listing every text channel with its state (✅ synced ➔ topic, ⏸ excluded, ➖ not synced). Pick a channel to **create a new topic**, **link it to an existing topic**, **unlink** it (also excludes it, so auto-create does not recreate it), or **exclude/include** it.
Telegram does not let bots list forum topics, so "existing topics" are the ones the bot has seen (messages, topic creation/rename events, or created by the bot).

### Account linking (any user)
Lets a person who is on both platforms be mentioned correctly on each side. It can be started from **either** platform; the code generated on one side is redeemed on the other:
* **From Discord**: `/linkaccount` → one-time code (ephemeral reply, only you see it, valid 10 min) → send `/linkaccount CODE` to the Telegram bot.
* **From Telegram**: send `/linkaccount` to the bot **in a private chat** (in a group it refuses, since a group would show the code) → run `/linkaccount code:CODE` in Discord.

Redeeming from a Telegram group works but the bot deletes the message right away; a private chat is better. After 5 wrong codes a user is blocked for 15 minutes. `/unlinkaccount` works on both platforms. A short privacy notice is shown when linking: only the Discord id and the Telegram id/@username are stored, locally, to translate mentions.

### Data protection
* `config.json`, `channels.json` and `settings.json` are forced to permissions `600` (owner only) and written atomically; `settings.json` holds the linked accounts and is git-ignored.
* Downloads happen **in RAM only, never on disk**, with a size cap (also while streaming), a timeout and no redirects. Discord attachments are only fetched from Discord's own CDN over https. File names are sanitized.
* Telegram avatars are **not** sent to Discord: the only URL Telegram offers embeds the bot token.
* Bot tokens are redacted from the logs.
* Telegram text can never ping `@everyone`, `@here` or roles on Discord.
* Management is owner-only (Telegram ids/usernames and `OWNER_DISCORD_ID`). Prefer ids over usernames in the `*_USERNAME(S)` options: a username can be changed or reclaimed, an id cannot.

### Updating from GitHub (`/update`)
The device must run from a **git clone** of the repository (`git clone <repo> && cd discordgram/standalone`), with your `config.json` inside `standalone/`.
* Telegram (owner): `/update` installs, `/update check` only looks. Discord (owner): `/update` (option `check`).
* It does `git fetch` + fast-forward only, never discards anything, and refuses if tracked files were edited locally.
* `config.json`, `channels.json` and `settings.json` are git-ignored, so an update never touches them; they are also copied to `standalone/backups/` first (last 10 kept).
* The new `server.js` must pass `node --check`, otherwise it is rolled back and nothing restarts.
* Restart: under **pm2** the process exits and pm2 relaunches it; without pm2 a detached copy is started. The bot then confirms the new version in Telegram.
* If a new version parses but crashes at runtime, SSH in and run `git reset --hard <previous hash>` (the hash is shown in the update message) and `pm2 restart discordgram`.

---

## 7. Surviving reboots and Android's battery killer

Run once on the phone, from the cloned repo (it never touches your data files):
```bash
bash standalone/termux/install-termux.sh
```
It installs a **Termux:Boot** script (`~/.termux/boot/discordgram.sh`) that, when the phone starts, acquires the wake lock, starts `sshd` and launches the bridge with pm2 — without opening Termux — and a guarded block in `~/.bashrc` for when you open Termux by hand. Boot output goes to `~/discordgram-boot.log`.

Android does not let a script do these, you must do them once:
1. Install the **Termux:Boot** app (same source as Termux) and open it once.
2. Settings → Apps → Termux **and** Termux:Boot → Battery: *No restrictions*, Autostart: ON.
3. Lock Termux in the recent-apps screen.
4. From a PC, the `adb` commands of section 2 (phantom-process killer on Android 12+).

The bridge itself also protects against silent network loss: it detects dead Discord connections through missing heartbeat ACKs, reconnects and **resumes** the session (no lost messages on short drops), every request has a timeout, and it requests the wake lock on start.
