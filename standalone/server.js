/**
 * DiscordGram Standalone Server for Termux / Node.js
 * 
 * 100% Outbound Connections:
 * - Discord Gateway: Outbound WebSocket client
 * - Telegram: Outbound Long Polling (getUpdates)
 * ZERO incoming open ports, 100% secure behind firewall/NAT.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

// When required from a test (not run directly) nothing is started and config.json is optional.
const IS_MAIN = require.main === module;

const CONFIG_FILE = path.join(__dirname, "config.json");
const CHANNELS_FILE = path.join(__dirname, "channels.json");
const SETTINGS_FILE = path.join(__dirname, "settings.json");

let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
} catch (err) {
  if (IS_MAIN) {
    console.error("FATAL: Could not read config.json:", err);
    process.exit(1);
  }
}

function saveJson(file, data) {
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error(`Error saving ${path.basename(file)}:`, err);
  }
}

// Tokens and linked-account data must only be readable by the user running the bot
if (IS_MAIN) {
  for (const f of [CONFIG_FILE, CHANNELS_FILE, SETTINGS_FILE]) {
    try {
      if (fs.existsSync(f) && (fs.statSync(f).mode & 0o077) !== 0) {
        fs.chmodSync(f, 0o600);
        console.warn(`[Security] ${path.basename(f)} was readable by other users: permissions fixed to 600`);
      }
    } catch {}
  }
}

// Load channels mapping
let channelMap = config.channels || {};
if (fs.existsSync(CHANNELS_FILE)) {
  try {
    channelMap = JSON.parse(fs.readFileSync(CHANNELS_FILE, "utf-8"));
  } catch {
    // Keep initial
  }
}

function saveChannels() {
  saveJson(CHANNELS_FILE, channelMap);
}

// Save initial channels if not yet created
if (IS_MAIN && !fs.existsSync(CHANNELS_FILE)) {
  saveChannels();
}

// Persistent runtime settings (exclusions, known topics, linked accounts)
let settings = { excludedDiscord: [], excludedTelegram: [], topics: {}, accountLinks: {} };
if (fs.existsSync(SETTINGS_FILE)) {
  try {
    settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8")) };
  } catch (err) {
    console.error("Could not parse settings.json, starting with defaults:", err.message);
  }
}

function saveSettings() {
  saveJson(SETTINGS_FILE, settings);
}

const DISCORD_API = "https://discord.com/api/v10";
const TELEGRAM_API = "https://api.telegram.org";

const DISCORD_BOT_TOKEN = config.DISCORD_BOT_TOKEN;
const TELEGRAM_BOT_TOKEN = config.TELEGRAM_BOT_TOKEN;
const DEFAULT_TELEGRAM_CHAT_ID = parseInt(config.DEFAULT_TELEGRAM_CHAT_ID, 10);
const DISCORD_GUILD_ID = config.DISCORD_GUILD_ID ? String(config.DISCORD_GUILD_ID) : "";
const AUTO_CREATE_TOPICS = config.AUTO_CREATE_TOPICS === "true" || config.AUTO_CREATE_TOPICS === true;

// Never let a token reach the logs (pm2 logs get copied around when asking for help)
const SECRETS = [DISCORD_BOT_TOKEN, TELEGRAM_BOT_TOKEN].filter(Boolean).map(String);
function redact(value) {
  let text = value instanceof Error ? value.stack || value.message : value;
  if (typeof text !== "string") return value;
  for (const secret of SECRETS) text = text.split(secret).join("[REDACTED]");
  return text;
}
if (IS_MAIN) {
  for (const level of ["log", "warn", "error"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => original(...args.map(redact));
  }
}

const OWNER_TELEGRAM_ID = config.OWNER_TELEGRAM_ID ? Number(config.OWNER_TELEGRAM_ID) : null;
const OWNER_TELEGRAM_USERNAME = config.OWNER_TELEGRAM_USERNAME ? String(config.OWNER_TELEGRAM_USERNAME).toLowerCase() : "";
// Discord snowflakes exceed JS number precision: it MUST be written as a string in config.json
const OWNER_DISCORD_ID = config.OWNER_DISCORD_ID ? String(config.OWNER_DISCORD_ID) : "";

const ALLOWED_ADMINS = [
  ...(OWNER_TELEGRAM_ID ? [OWNER_TELEGRAM_ID] : []),
  ...(config.ADMIN_TELEGRAM_USER_IDS || []).map((id) => Number(id)),
];
const ALLOWED_USERNAMES = [
  ...(OWNER_TELEGRAM_USERNAME ? [OWNER_TELEGRAM_USERNAME] : []),
  ...(config.ADMIN_TELEGRAM_USERNAMES || []).map((u) => String(u).toLowerCase()),
];

if (IS_MAIN) {
  console.log("--------------------------------------------------");
  console.log("🚀 Starting DiscordGram Standalone Bridge");
  console.log(`• Node Version: ${process.version}`);
  console.log(`• Telegram Owner Configured: ${OWNER_TELEGRAM_ID ? "Yes (Protected)" : "No (commands disabled)"}`);
  console.log(`• Discord Owner Configured: ${OWNER_DISCORD_ID ? "Yes (Protected)" : "No (/panel disabled)"}`);
  console.log(`• Default Telegram Supergroup: ${DEFAULT_TELEGRAM_CHAT_ID}`);
  console.log(`• Initial Mapped Channels: ${Object.keys(channelMap).length}`);
  console.log(`• Auto-create Topics: ${AUTO_CREATE_TOPICS}`);
  console.log("--------------------------------------------------");
}

// --------------------------------------------------------------------------
// Settings helpers: exclusions, known topics, account links
// --------------------------------------------------------------------------
function tgKey(chatId, threadId) {
  return `${chatId}:${threadId || 0}`;
}

function isDiscordExcluded(channelId) {
  return settings.excludedDiscord.includes(String(channelId));
}

// Per-channel direction: "both" (default), "dc2tg" (Discord -> Telegram only, Telegram is read-only)
// or "tg2dc" (Telegram -> Discord only)
const DIRECTION_LABELS = {
  both: "Discord ⇄ Telegram",
  dc2tg: "Discord ➔ Telegram only (Telegram is read-only)",
  tg2dc: "Telegram ➔ Discord only",
};

function getDirection(target) {
  return DIRECTION_LABELS[target?.direction] ? target.direction : "both";
}

function isTelegramExcluded(chatId, threadId) {
  return settings.excludedTelegram.includes(tgKey(chatId, threadId));
}

function setInList(list, value, present) {
  const idx = list.indexOf(value);
  if (present && idx === -1) list.push(value);
  if (!present && idx !== -1) list.splice(idx, 1);
}

function setDiscordExcluded(channelId, excluded) {
  setInList(settings.excludedDiscord, String(channelId), excluded);
  saveSettings();
}

function setTelegramExcluded(chatId, threadId, excluded) {
  setInList(settings.excludedTelegram, tgKey(chatId, threadId), excluded);
  saveSettings();
}

function rememberTopic(chatId, threadId, name) {
  if (!threadId) return;
  const key = tgKey(chatId, threadId);
  if (name && settings.topics[key] !== name) {
    settings.topics[key] = name;
    saveSettings();
  } else if (!name && !settings.topics[key]) {
    settings.topics[key] = `Topic ${threadId}`;
    saveSettings();
  }
}

function topicName(chatId, threadId) {
  if (!threadId) return "General";
  return settings.topics[tgKey(chatId, threadId)] || `Topic ${threadId}`;
}

function findLinkByTelegramId(telegramId) {
  for (const [discordId, link] of Object.entries(settings.accountLinks)) {
    if (link.telegramId === telegramId) return { discordId, ...link };
  }
  return null;
}

function findLinkByTelegramUsername(username) {
  const wanted = String(username || "").toLowerCase();
  if (!wanted) return null;
  for (const [discordId, link] of Object.entries(settings.accountLinks)) {
    if (link.telegramUsername && link.telegramUsername.toLowerCase() === wanted) return { discordId, ...link };
  }
  return null;
}

// Keep the stored @username/name of linked Telegram users fresh (usernames can change)
function refreshLinkedTelegramUser(from) {
  if (!from) return;
  const link = findLinkByTelegramId(from.id);
  if (!link) return;
  const stored = settings.accountLinks[link.discordId];
  const username = from.username || null;
  const name = `${from.first_name || ""}${from.last_name ? " " + from.last_name : ""}`.trim();
  if (stored.telegramUsername !== username || stored.telegramName !== name) {
    stored.telegramUsername = username;
    stored.telegramName = name;
    saveSettings();
  }
}

// One-time codes used to prove that the same person owns a Discord and a Telegram account.
// A code generated on one platform can only be redeemed from the OTHER platform.
const pendingLinks = new Map(); // code -> { platform, id, name, username, expires }
const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const LINK_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const failedLinkAttempts = new Map(); // "platform:id" -> { count, until }

const PRIVACY_NOTICE =
  "Linking stores only your Discord id and your Telegram id/@username on the bot owner's device, " +
  "to translate mentions between both apps. Nothing is shared with third parties. " +
  "Use /unlinkaccount anytime to delete it.";

function createLinkCode(info) {
  for (const [code, p] of pendingLinks) {
    if (p.expires < Date.now() || (p.platform === info.platform && p.id === info.id)) pendingLinks.delete(code);
  }
  let code = "";
  for (const b of crypto.randomBytes(8)) code += LINK_CODE_ALPHABET[b % LINK_CODE_ALPHABET.length];
  pendingLinks.set(code, { ...info, expires: Date.now() + LINK_CODE_TTL_MS });
  return code;
}

/** Returns { pending } on success or { error } (invalid / expired / rate limited) */
function redeemLinkCode(code, redeemerPlatform, redeemerId) {
  const key = `${redeemerPlatform}:${redeemerId}`;
  const fails = failedLinkAttempts.get(key);
  if (fails && fails.until > Date.now()) return { error: "Too many wrong codes. Try again in a few minutes." };

  const pending = pendingLinks.get(code);
  if (pending && pending.expires >= Date.now() && pending.platform !== redeemerPlatform) {
    pendingLinks.delete(code);
    failedLinkAttempts.delete(key);
    return { pending };
  }

  const count = (fails?.count || 0) + 1;
  failedLinkAttempts.set(key, { count, until: count >= 5 ? Date.now() + 15 * 60 * 1000 : 0 });
  return { error: "Invalid or expired code." };
}

/** Stores the link, keeping it strictly one Discord account <-> one Telegram account */
function completeLink(discord, telegram) {
  delete settings.accountLinks[discord.id];
  for (const [discordId, link] of Object.entries(settings.accountLinks)) {
    if (link.telegramId === telegram.id) delete settings.accountLinks[discordId];
  }
  settings.accountLinks[discord.id] = {
    telegramId: telegram.id,
    telegramUsername: telegram.username || null,
    telegramName: telegram.name || "",
    discordName: discord.name || "",
  };
  saveSettings();
  console.log(`[Accounts] Linked Discord ${discord.id} <-> Telegram ${telegram.id}`);
}

// --------------------------------------------------------------------------
// HTML / Formatting Helpers
// --------------------------------------------------------------------------
function escapeHtml(s) {
  if (!s) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

function stripHtml(html) {
  return String(html)
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function truncateText(text, maxLen = 140) {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3) + "...";
}

function discordDisplayName(user, member) {
  return member?.nick || user?.global_name || user?.username || "user";
}

/**
 * Converts Discord markdown into the closest Telegram HTML equivalent.
 * ctx (all optional): userHtml(id), roleName(id), channelName(id)
 */
function discordToTelegramHtml(input, ctx = {}) {
  const stash = [];
  const hold = (html) => {
    stash.push(html);
    return `\u0000${stash.length - 1}\u0000`;
  };
  let s = String(input || "").replace(/\u0000/g, "");

  // Code first: nothing inside it may be interpreted
  s = s.replace(/```(?:([\w+-]+)\n)?([\s\S]*?)```/g, (_, lang, code) => {
    const body = escapeHtml(code.replace(/^\n|\n$/g, ""));
    return hold(lang ? `<pre><code class="language-${escapeAttr(lang)}">${body}</code></pre>` : `<pre>${body}</pre>`);
  });
  s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${escapeHtml(code)}</code>`));

  // Backslash-escaped markdown characters stay literal
  s = s.replace(/\\([\\*_~|`>#\-\[\]()])/g, (_, c) => hold(escapeHtml(c)));

  // Discord entities
  s = s.replace(/<@!?(\d+)>/g, (_, id) => hold(ctx.userHtml ? ctx.userHtml(id) : "@user"));
  s = s.replace(/<@&(\d+)>/g, (_, id) => hold(`@${escapeHtml(ctx.roleName?.(id) || "role")}`));
  s = s.replace(/<#(\d+)>/g, (_, id) => hold(`#${escapeHtml(ctx.channelName?.(id) || "channel")}`));
  s = s.replace(/<a?:(\w+):\d+>/g, (_, name) => hold(`:${escapeHtml(name)}:`));
  s = s.replace(/<t:(-?\d+)(?::[tTdDfFR])?>/g, (_, ts) => {
    const d = new Date(Number(ts) * 1000);
    return hold(isNaN(d) ? "" : escapeHtml(d.toISOString().replace("T", " ").slice(0, 16) + " UTC"));
  });

  // Links: [text](url), <url>, bare url (kept out of the markdown pass so _ and * in URLs survive)
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text, url) =>
    hold(`<a href="${escapeAttr(url)}">${escapeHtml(text)}</a>`)
  );
  s = s.replace(/<(https?:\/\/[^>\s]+)>/g, (_, url) => hold(escapeHtml(url)));
  s = s.replace(/https?:\/\/[^\s<>]+/g, (url) => hold(escapeHtml(url)));

  s = escapeHtml(s);

  // Line-level: headings, subtext, lists
  s = s.replace(/^#{1}[ \t]+(.+)$/gm, "<b><u>$1</u></b>");
  s = s.replace(/^#{2,3}[ \t]+(.+)$/gm, "<b>$1</b>");
  s = s.replace(/^-#[ \t]+(.+)$/gm, "<i>$1</i>");
  s = s.replace(/^([ \t]*)[-*][ \t]+(?=\S)/gm, "$1• ");

  // Inline styles
  s = s.replace(/\*\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*\*/g, "<b><i>$1</i></b>");
  s = s.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, "<b>$1</b>");
  s = s.replace(/__(?=\S)([\s\S]+?)(?<=\S)__/g, "<u>$1</u>");
  s = s.replace(/\*(?=[^\s*])([^\n]+?)(?<=[^\s*])\*/g, "<i>$1</i>");
  s = s.replace(/(?<![\w])_(?=[^\s_])([^\n]+?)(?<=[^\s_])_(?![\w])/g, "<i>$1</i>");
  s = s.replace(/~~(?=\S)([\s\S]+?)(?<=\S)~~/g, "<s>$1</s>");
  s = s.replace(/\|\|(?=\S)([\s\S]+?)(?<=\S)\|\|/g, "<tg-spoiler>$1</tg-spoiler>");

  // Block quotes
  s = s.replace(/^&gt;&gt;&gt; ?([\s\S]*)$/m, (_, rest) => `<blockquote>${rest}</blockquote>`);
  s = s.replace(/(?:^&gt; ?.*(?:\n|$))+/gm, (block) =>
    `<blockquote>${block.replace(/^&gt; ?/gm, "").replace(/\n$/, "")}</blockquote>`
  );

  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)]).trim();
}

/** Plain-text version of a Discord message (mentions resolved) for reply previews */
function plainifyDiscordText(text, mentions = []) {
  return String(text || "")
    .replace(/<@!?(\d+)>/g, (_, id) => {
      const u = mentions.find((m) => m.id === id);
      return `@${u ? discordDisplayName(u, u.member) : "user"}`;
    })
    .replace(/<@&\d+>/g, "@role")
    .replace(/<#\d+>/g, "#channel")
    .replace(/<a?:(\w+):\d+>/g, ":$1:");
}

// --- Discord guild lookups used to render <@&role> and <#channel> ---
const guildRolesCache = new Map(); // guildId -> { at, roles: Map }
const channelNameCache = new Map(); // channelId -> name

async function getGuildRoleNames(guildId) {
  const cached = guildRolesCache.get(guildId);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.roles;
  const res = await fetch(`${DISCORD_API}/guilds/${guildId}/roles`, {
    headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
  });
  if (!res.ok) throw new Error(`roles ${res.status}`);
  const roles = new Map((await res.json()).map((r) => [r.id, r.name]));
  guildRolesCache.set(guildId, { at: Date.now(), roles });
  return roles;
}

async function getDiscordChannelName(channelId) {
  if (channelMap[channelId]?.name) return channelMap[channelId].name;
  if (channelNameCache.has(channelId)) return channelNameCache.get(channelId);
  const res = await fetch(`${DISCORD_API}/channels/${channelId}`, {
    headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
  });
  if (!res.ok) throw new Error(`channel ${res.status}`);
  const name = (await res.json()).name || null;
  if (name) channelNameCache.set(channelId, name);
  return name;
}

/** Builds the lookup context for discordToTelegramHtml (resolves roles/channels first, they need network) */
async function buildDiscordRenderContext(content, data) {
  const roleNames = new Map();
  const channelNames = new Map();

  if (data.guild_id && /<@&\d+>/.test(content)) {
    try {
      const roles = await getGuildRoleNames(data.guild_id);
      for (const [id, name] of roles) roleNames.set(id, name);
    } catch {}
  }
  for (const m of content.matchAll(/<#(\d+)>/g)) {
    try {
      const name = await getDiscordChannelName(m[1]);
      if (name) channelNames.set(m[1], name);
    } catch {}
  }

  return {
    roleName: (id) => roleNames.get(id),
    channelName: (id) => channelNames.get(id),
    userHtml: (id) => {
      const u = (data.mentions || []).find((m) => m.id === id);
      const name = u ? discordDisplayName(u, u.member) : "user";
      const link = settings.accountLinks[id];
      if (link) {
        // Linked account: mention the real Telegram user
        if (link.telegramUsername) return `@${escapeHtml(link.telegramUsername)}`;
        return `<a href="tg://user?id=${link.telegramId}">${escapeHtml(name)}</a>`;
      }
      return `@${escapeHtml(name)}`;
    },
  };
}

function formatDiscordReplyQuote(referenced) {
  if (!referenced) return "";
  const authorName = referenced.author?.global_name || referenced.author?.username || "User";
  let content = referenced.content ? truncateText(plainifyDiscordText(referenced.content, referenced.mentions)) : "";

  if (!content && referenced.attachments && referenced.attachments.length > 0) {
    const isImage = referenced.attachments.some(a => a.content_type?.startsWith("image/"));
    const isVideo = referenced.attachments.some(a => a.content_type?.startsWith("video/"));
    content = isImage ? "[🖼️ Photo]" : isVideo ? "[🎥 Video]" : "[📎 Attachment]";
  }

  if (!content) content = "[Previous message]";
  return `<blockquote><b>↩️ In reply to @${escapeHtml(authorName)}:</b>\n${escapeHtml(content)}</blockquote>\n`;
}

/**
 * Replaces @username / text_mention of Telegram users that linked their Discord account
 * with real Discord mentions. Returns the new text and the Discord ids that may be pinged.
 */
function telegramMentionsToDiscord(text, entities) {
  const userIds = new Set();
  if (!text || !entities || entities.length === 0) return { text: text || "", userIds: [] };

  const edits = [];
  for (const e of entities) {
    let link = null;
    if (e.type === "mention") link = findLinkByTelegramUsername(text.slice(e.offset + 1, e.offset + e.length));
    else if (e.type === "text_mention" && e.user) link = findLinkByTelegramId(e.user.id);
    if (link) edits.push({ offset: e.offset, length: e.length, discordId: link.discordId });
  }

  edits.sort((a, b) => b.offset - a.offset);
  let out = text;
  for (const ed of edits) {
    out = out.slice(0, ed.offset) + `<@${ed.discordId}>` + out.slice(ed.offset + ed.length);
    userIds.add(ed.discordId);
  }
  return { text: out, userIds: [...userIds] };
}

function formatTelegramReplyQuote(replyTo) {
  if (!replyTo || replyTo.forum_topic_created) return "";
  const from = replyTo.from;
  const authorName = from ? (from.first_name + (from.last_name ? ` ${from.last_name}` : "")) : "User";

  let content = replyTo.text || replyTo.caption || "";
  if (content) {
    content = truncateText(content);
  } else if (replyTo.photo && replyTo.photo.length > 0) {
    content = "[🖼️ Photo]";
  } else if (replyTo.video) {
    content = "[🎥 Video]";
  } else if (replyTo.animation) {
    content = "[🎞️ GIF]";
  } else if (replyTo.document) {
    content = `[📎 Document: ${replyTo.document.file_name || "file"}]`;
  } else {
    content = "[Previous message]";
  }

  return `> ↩️ **In reply to @${authorName}:** ${content}\n\n`;
}

// --------------------------------------------------------------------------
// Discord REST API & Webhooks
// --------------------------------------------------------------------------
const webhookCache = new Map();

async function getOrCreateDiscordWebhook(channelId) {
  if (webhookCache.has(channelId)) {
    return webhookCache.get(channelId);
  }

  const res = await fetch(`${DISCORD_API}/channels/${channelId}/webhooks`, {
    headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Failed to list webhooks for channel ${channelId}: ${res.status} ${err}`);
  }

  const list = await res.json();
  const existing = list.find((w) => w.name === "tg-bridge");
  if (existing) {
    const url = `${DISCORD_API}/webhooks/${existing.id}/${existing.token}`;
    webhookCache.set(channelId, url);
    return url;
  }

  const createRes = await fetch(`${DISCORD_API}/channels/${channelId}/webhooks`, {
    method: "POST",
    headers: {
      Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "tg-bridge" }),
  });

  if (!createRes.ok) {
    const err = await createRes.text();
    throw new Error(`Failed to create webhook in channel ${channelId}: ${createRes.status} ${err}`);
  }

  const created = await createRes.json();
  const url = `${DISCORD_API}/webhooks/${created.id}/${created.token}`;
  webhookCache.set(channelId, url);
  return url;
}

async function sendToDiscord(channelId, content, username, avatarUrl, attachments = [], mentionUserIds = []) {
  const webhookUrl = await getOrCreateDiscordWebhook(channelId);

  // Safety: Discord enforces a 2000 character maximum limit on message content
  let safeContent = content || "";
  if (safeContent.length > 1900) {
    safeContent = safeContent.slice(0, 1890) + "... [truncated]";
  }

  const SUFFIX = " (sent from Telegram)";
  let effectiveUsername = username;
  if (username) {
    const maxBase = 32 - SUFFIX.length;
    const base = username.length > maxBase ? username.slice(0, maxBase) : username;
    effectiveUsername = `${base}${SUFFIX}`;
  }

  // If no attachments, send simple JSON payload
  if (!attachments || attachments.length === 0) {
    // Never let Telegram text ping @everyone/@here/roles; only linked users may be mentioned
    const payload = { content: safeContent || " ", allowed_mentions: { parse: [], users: mentionUserIds } };
    if (effectiveUsername) payload.username = effectiveUsername;
    if (avatarUrl) payload.avatar_url = avatarUrl;

    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Failed sending to Discord webhook: ${res.status} ${err}`);
    }
    return;
  }

  // With attachments: upload binary multipart/form-data (token is never leaked!)
  const form = new FormData();
  const payloadJson = {
    content: safeContent || "",
    allowed_mentions: { parse: [], users: mentionUserIds },
  };
  if (effectiveUsername) payloadJson.username = effectiveUsername;
  if (avatarUrl) payloadJson.avatar_url = avatarUrl;

  form.append("payload_json", JSON.stringify(payloadJson));

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const blob = new Blob([att.buffer], { type: att.contentType || "application/octet-stream" });
    form.append(`files[${i}]`, blob, att.fileName || `file_${i}`);
  }

  const res = await fetch(webhookUrl, {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Failed sending multipart attachment to Discord: ${res.status} ${err}`);
  }
}

// --------------------------------------------------------------------------
// Telegram API
// --------------------------------------------------------------------------
async function callTelegramApi(method, body = {}) {
  const res = await fetch(`${TELEGRAM_API}/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Telegram API ${method} error ${res.status}: ${err}`);
  }

  return await res.json();
}

const TG_CAPTION_MAX = 1024;
const TG_TEXT_MAX = 4096;
const TG_MAX_UPLOAD = 45 * 1024 * 1024; // bot upload limit is 50 MB, keep some margin
const TG_MAX_PHOTO = 10 * 1024 * 1024;
const TG_CHUNK_BYTES = 64 * 1024 * 1024; // max bytes held in RAM at once while uploading

async function callTelegramMultipart(method, fields, files) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  for (const f of files) {
    form.append(f.field, new Blob([f.buffer], { type: f.contentType || "application/octet-stream" }), f.fileName);
  }

  const res = await fetch(`${TELEGRAM_API}/bot${TELEGRAM_BOT_TOKEN}/${method}`, { method: "POST", body: form });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Telegram API ${method} error ${res.status}: ${err}`);
  }
  return await res.json();
}

/** Runs send(html) with HTML formatting; if Telegram rejects the markup, retries as plain text */
async function sendWithHtmlFallback(send) {
  try {
    return await send(true);
  } catch (err) {
    if (/parse entities/i.test(err.message)) return await send(false);
    throw err;
  }
}

function fitTelegramText(html) {
  if (html.length <= TG_TEXT_MAX) return html;
  return escapeHtml(stripHtml(html).slice(0, TG_TEXT_MAX - 20)) + "…";
}

async function sendTelegramText(chatId, threadId, html) {
  html = fitTelegramText(html);
  if (!html.trim()) return;
  await sendWithHtmlFallback((useHtml) => {
    const payload = {
      chat_id: chatId,
      text: useHtml ? html : stripHtml(html),
      disable_web_page_preview: false,
    };
    if (useHtml) payload.parse_mode = "HTML";
    if (threadId) payload.message_thread_id = threadId;
    return callTelegramApi("sendMessage", payload);
  });
}

function attachmentKind(att) {
  const ct = (att.content_type || "").toLowerCase();
  const fn = (att.filename || "").toLowerCase();
  if (ct === "image/gif" || fn.endsWith(".gif")) return "gif";
  if (/^image\/(jpeg|png|webp)$/.test(ct) || /\.(jpe?g|png|webp)$/.test(fn)) {
    return att.size <= TG_MAX_PHOTO ? "photo" : "document";
  }
  if (/^video\/(mp4|quicktime)$/.test(ct) || /\.(mp4|mov|m4v)$/.test(fn)) return "video";
  if (ct.startsWith("audio/") || /\.(mp3|m4a|ogg|oga|flac|wav)$/.test(fn)) return "audio";
  return "document";
}

// Telegram media groups cannot mix everything: photos+videos together, audios together, documents together
function attachmentClass(kind) {
  if (kind === "photo" || kind === "video") return "visual";
  if (kind === "audio") return "audio";
  return "doc";
}

const SINGLE_METHOD = {
  photo: ["sendPhoto", "photo"],
  video: ["sendVideo", "video"],
  audio: ["sendAudio", "audio"],
  gif: ["sendAnimation", "animation"],
  document: ["sendDocument", "document"],
};

const DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_TG_TO_DISCORD = 25 * 1024 * 1024; // Discord webhook upload limit

function sanitizeFileName(name, fallback = "file") {
  const clean = String(name || "").replace(/[\\/\u0000-\u001f\u007f]/g, "_").replace(/^\.+/, "").slice(-100);
  return clean || fallback;
}

/** Downloads into RAM only (never to disk), refusing redirects and anything above maxBytes */
async function fetchLimited(url, maxBytes, timeoutMs = 90000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!res.ok) throw new Error(`download ${res.status}`);
  const declared = Number(res.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw new Error("file too large");

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      try { await res.body.cancel(); } catch {}
      throw new Error("file too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function downloadAttachment(att) {
  // Only Discord's own CDN over https: the url comes from message data and must never point elsewhere
  const url = new URL(att.url);
  if (url.protocol !== "https:" || !DISCORD_CDN_HOSTS.has(url.hostname)) throw new Error("untrusted attachment host");
  return fetchLimited(url, TG_MAX_UPLOAD);
}

async function uploadSingleToTelegram(target, item, captionHtml) {
  const [method, field] = SINGLE_METHOD[item.kind];
  return sendWithHtmlFallback((useHtml) => {
    const fields = { chat_id: target.chatId, message_thread_id: target.threadId || undefined };
    if (captionHtml) {
      fields.caption = useHtml ? captionHtml : stripHtml(captionHtml);
      if (useHtml) fields.parse_mode = "HTML";
    }
    if (item.kind === "video") fields.supports_streaming = true;
    return callTelegramMultipart(method, fields, [
      { field, buffer: item.buffer, fileName: item.fileName, contentType: item.contentType },
    ]);
  });
}

async function uploadGroupToTelegram(target, items, captionHtml, asDocuments) {
  return sendWithHtmlFallback((useHtml) => {
    const media = items.map((item, i) => {
      const entry = {
        type: asDocuments ? "document" : item.kind === "photo" ? "photo" : item.kind === "video" ? "video" : item.kind === "audio" ? "audio" : "document",
        media: `attach://f${i}`,
      };
      if (i === 0 && captionHtml) {
        entry.caption = useHtml ? captionHtml : stripHtml(captionHtml);
        if (useHtml) entry.parse_mode = "HTML";
      }
      return entry;
    });
    const files = items.map((item, i) => ({
      field: `f${i}`,
      buffer: item.buffer,
      fileName: item.fileName,
      contentType: item.contentType,
    }));
    return callTelegramMultipart(
      "sendMediaGroup",
      { chat_id: target.chatId, message_thread_id: target.threadId || undefined, media },
      files
    );
  });
}

// Sends one downloaded batch; if Telegram refuses it as photo/video/gif, retries as plain documents
async function uploadBatchToTelegram(target, items, captionHtml) {
  const canFallback = items.some((i) => i.kind === "photo" || i.kind === "video" || i.kind === "gif");
  try {
    if (items.length === 1) return await uploadSingleToTelegram(target, items[0], captionHtml);
    return await uploadGroupToTelegram(target, items, captionHtml, false);
  } catch (err) {
    if (!canFallback) throw err;
    console.warn(`[DC -> TG] Media upload failed (${err.message.slice(0, 120)}), retrying as document(s)`);
    if (items.length === 1) return await uploadSingleToTelegram(target, { ...items[0], kind: "document" }, captionHtml);
    return await uploadGroupToTelegram(target, items, captionHtml, true);
  }
}

/**
 * Sends a Discord message to Telegram. Attachments are downloaded in RAM and uploaded natively
 * (several attachments become one album), so no Discord CDN url ends up in Telegram.
 * Only files that cannot be uploaded fall back to a link.
 */
async function sendToTelegram(chatId, threadId, bodyHtml, authorName, replyQuote, attachments = []) {
  const target = { chatId, threadId };
  const header = authorName ? `<b>${escapeHtml(authorName)}</b> (sent from Discord):\n` : "";
  const fullHtml = `${replyQuote || ""}${header}${bodyHtml || ""}`.trim();

  if (attachments.length === 0) {
    await sendTelegramText(chatId, threadId, fullHtml);
    return { uploaded: 0, linked: 0 };
  }

  let captionHtml = fullHtml.length <= TG_CAPTION_MAX ? fullHtml : "";
  if (!captionHtml && fullHtml) await sendTelegramText(chatId, threadId, fullHtml);

  const failed = [];
  let uploaded = 0;
  const items = [];
  for (const att of attachments) {
    if (att.size > TG_MAX_UPLOAD) {
      failed.push(att);
      continue;
    }
    const kind = attachmentKind(att);
    items.push({ att, kind, cls: attachmentClass(kind), size: att.size || 0 });
  }

  const flush = async (chunk) => {
    const ready = [];
    for (const it of chunk) {
      try {
        ready.push({
          ...it,
          buffer: await downloadAttachment(it.att),
          fileName: sanitizeFileName(it.att.filename),
          contentType: it.att.content_type,
        });
      } catch (err) {
        console.warn(`[DC -> TG] Could not download attachment ${it.att.filename}: ${err.message}`);
        failed.push(it.att);
      }
    }
    if (ready.length === 0) return;
    try {
      await uploadBatchToTelegram(target, ready, captionHtml);
      captionHtml = ""; // the caption only goes with the first batch
      uploaded += ready.length;
    } catch (err) {
      console.warn(`[DC -> TG] Could not upload ${ready.length} attachment(s): ${err.message.slice(0, 200)}`);
      for (const r of ready) failed.push(r.att);
    }
  };

  for (const cls of ["visual", "audio", "doc"]) {
    let chunk = [];
    let bytes = 0;
    for (const it of items.filter((i) => i.cls === cls)) {
      if (chunk.length >= 10 || (chunk.length > 0 && bytes + it.size > TG_CHUNK_BYTES)) {
        await flush(chunk);
        chunk = [];
        bytes = 0;
      }
      chunk.push(it);
      bytes += it.size;
    }
    if (chunk.length > 0) await flush(chunk);
  }

  // Whatever could not be uploaded is sent as a link, together with the text if it never went out
  const links = failed.map((a) => `📎 <a href="${escapeAttr(a.url)}">${escapeHtml(a.filename || "file")}</a>`);
  if (captionHtml) {
    await sendTelegramText(chatId, threadId, [captionHtml, ...links].join("\n"));
  } else if (links.length > 0) {
    await sendTelegramText(chatId, threadId, `⚠️ Could not upload to Telegram:\n${links.join("\n")}`);
  }
  return { uploaded, linked: failed.length };
}

async function createTelegramForumTopic(chatId, name) {
  const cleanName = (name || "New Topic").slice(0, 128);
  const data = await callTelegramApi("createForumTopic", {
    chat_id: chatId,
    name: cleanName,
  });
  rememberTopic(chatId, data.result.message_thread_id, data.result.name);
  return {
    threadId: data.result.message_thread_id,
    name: data.result.name,
  };
}

// --------------------------------------------------------------------------
// Channel Mapping Helpers
// --------------------------------------------------------------------------
function findDiscordChannelForTelegram(chatId, threadId) {
  const tId = threadId || 0;
  for (const [discordId, target] of Object.entries(channelMap)) {
    const targetChat = target.chatId;
    const targetThread = target.threadId || 0;
    if (targetChat === chatId && targetThread === tId) {
      return discordId;
    }
  }
  return null;
}

function findTelegramTargetForDiscord(channelId) {
  return channelMap[channelId] || null;
}

// --------------------------------------------------------------------------
// Telegram Long Polling Loop
// --------------------------------------------------------------------------
let tgOffset = 0; // next update id to request; also used to acknowledge updates before a restart

async function startTelegramPolling() {
  console.log("📡 Initializing Telegram Long Polling...");
  try {
    // Delete existing webhook so getUpdates works
    await callTelegramApi("deleteWebhook", { drop_pending_updates: false });
    console.log("✅ Telegram webhook cleared. Long Polling ready.");
  } catch (err) {
    console.warn("Notice clearing webhook:", err.message);
  }

  await sendRestartNotice();

  async function poll() {
    try {
      const url = `${TELEGRAM_API}/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${tgOffset}&timeout=30&allowed_updates=["message","edited_message"]`;
      // Long poll lasts 30s; the abort guards against a half-dead TCP connection that would hang forever
      const res = await fetch(url, { signal: AbortSignal.timeout(45000) });
      if (!res.ok) {
        throw new Error(`getUpdates status ${res.status}`);
      }

      const data = await res.json();
      const updates = data.result || [];

      for (const update of updates) {
        tgOffset = update.update_id + 1;
        const msg = update.message || update.edited_message;
        if (!msg) continue;

        // Skip bot's own messages
        if (msg.from && msg.from.is_bot) continue;

        await handleTelegramIncomingMessage(msg);
      }
    } catch (err) {
      console.error("Polling error (will retry in 3s):", err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }

    setImmediate(poll);
  }

  poll();
}

function recordTelegramTopics(msg) {
  const chatId = msg.chat.id;
  if (msg.forum_topic_created) {
    rememberTopic(chatId, msg.message_thread_id || msg.message_id, msg.forum_topic_created.name);
  } else if (msg.forum_topic_edited?.name && msg.message_thread_id) {
    rememberTopic(chatId, msg.message_thread_id, msg.forum_topic_edited.name);
  } else if (msg.message_thread_id) {
    // First-level replies in a topic point to the topic's creation message, which carries its name
    rememberTopic(chatId, msg.message_thread_id, msg.reply_to_message?.forum_topic_created?.name);
  }
}

async function handleTelegramIncomingMessage(msg) {
  const chatId = msg.chat.id;
  const threadId = msg.message_thread_id || 0;
  const text = msg.text || msg.caption || "";

  recordTelegramTopics(msg);
  refreshLinkedTelegramUser(msg.from);

  // 1. Check for commands (/sync, /status, /exclude, /linkaccount ...)
  if (text.startsWith("/")) {
    const handled = await handleTelegramCommand(msg, text, chatId, threadId);
    if (handled) return;
  }

  // 2. Find mapped Discord channel
  const discordChannelId = findDiscordChannelForTelegram(chatId, threadId);
  if (!discordChannelId) {
    return; // Not mapped
  }
  if (isDiscordExcluded(discordChannelId) || isTelegramExcluded(chatId, threadId)) {
    return; // Excluded from the bridge
  }
  if (getDirection(channelMap[discordChannelId]) === "dc2tg") {
    return; // One-way channel (e.g. announcements): Telegram users cannot write to Discord
  }

  const from = msg.from;
  const username = from
    ? `${from.first_name || ""}${from.last_name ? " " + from.last_name : ""}`.trim() || from.username || "TelegramUser"
    : "TelegramUser";

  const replyQuote = formatTelegramReplyQuote(msg.reply_to_message);
  // @username / text mentions of users with a linked account become real Discord mentions
  const mentions = telegramMentionsToDiscord(text, msg.entities || msg.caption_entities);
  let content = `${replyQuote}${mentions.text}`.trim();

  // Handle Telegram Media: Download binary in RAM and upload to Discord as native attachments (ZERO secrets leaked!)
  const attachments = [];
  let fileIdToDownload = null;
  let defaultFileName = "attachment";
  let contentType = "application/octet-stream";

  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    fileIdToDownload = largest.file_id;
    defaultFileName = "photo.jpg";
    contentType = "image/jpeg";
  } else if (msg.document) {
    fileIdToDownload = msg.document.file_id;
    defaultFileName = msg.document.file_name || "document.bin";
    contentType = msg.document.mime_type || "application/octet-stream";
  } else if (msg.video) {
    fileIdToDownload = msg.video.file_id;
    defaultFileName = msg.video.file_name || "video.mp4";
    contentType = msg.video.mime_type || "video/mp4";
  } else if (msg.audio) {
    fileIdToDownload = msg.audio.file_id;
    defaultFileName = msg.audio.file_name || "audio.mp3";
    contentType = msg.audio.mime_type || "audio/mpeg";
  } else if (msg.voice) {
    fileIdToDownload = msg.voice.file_id;
    defaultFileName = "voice.ogg";
    contentType = "audio/ogg";
  } else if (msg.animation) {
    fileIdToDownload = msg.animation.file_id;
    defaultFileName = msg.animation.file_name || "animation.gif";
    contentType = msg.animation.mime_type || "image/gif";
  }

  if (fileIdToDownload) {
    try {
      const fileInfo = await callTelegramApi("getFile", { file_id: fileIdToDownload });
      const filePath = fileInfo.result?.file_path;
      if (filePath) {
        const downloadUrl = `${TELEGRAM_API}/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`;
        attachments.push({
          buffer: await fetchLimited(downloadUrl, MAX_TG_TO_DISCORD),
          fileName: sanitizeFileName(defaultFileName),
          contentType,
        });
      }
    } catch (err) {
      console.warn("Could not fetch Telegram media file:", err.message);
    }
  }

  if (!content && attachments.length === 0) return;

  // No avatar: the only url Telegram offers embeds the bot token, which Discord would then receive
  const avatarUrl = null;

  try {
    await sendToDiscord(discordChannelId, content, username, avatarUrl, attachments, mentions.userIds);
    console.log(`[TG -> DC] Forwarded message from @${username} to Discord #${discordChannelId} (${attachments.length} attachments)`);
  } catch (err) {
    console.error(`[TG -> DC Error]:`, err.message);
  }
}

const ADMIN_COMMANDS = new Set(["/status", "/channels", "/list", "/sync", "/link", "/unlink", "/exclude", "/include", "/excluded", "/update", "/direction", "/readonly"]);

async function handleTelegramCommand(msg, text, chatId, threadId) {
  const [cmd, ...args] = text.split(/\s+/);
  const command = cmd.toLowerCase().split("@")[0];

  const reply = async (replyText) => {
    await callTelegramApi("sendMessage", {
      chat_id: chatId,
      message_thread_id: threadId !== 0 ? threadId : undefined,
      text: replyText,
      parse_mode: "HTML",
    });
  };

  // ------------------------------------------------------------------------
  // Public commands: any user may link/unlink THEIR OWN accounts
  // ------------------------------------------------------------------------
  if (command === "/linkaccount") {
    if (!msg.from) return true;
    const isPrivate = msg.chat.type === "private";
    const code = (args[0] || "").trim().toUpperCase();
    const tgName = `${msg.from.first_name || ""}${msg.from.last_name ? " " + msg.from.last_name : ""}`.trim();

    // No code: generate one here. Only in a private chat, since a group would show it to everybody.
    if (!code) {
      if (!isPrivate) {
        await reply(
          "🔒 To link your accounts, open a <b>private chat with me</b> and send <code>/linkaccount</code> there.\n" +
          "(If you already have a code from Discord, send <code>/linkaccount CODE</code>.)"
        );
        return true;
      }
      const newCode = createLinkCode({ platform: "telegram", id: msg.from.id, name: tgName, username: msg.from.username || null });
      await reply(
        `🔗 Your link code (valid 10 minutes):\n<code>${newCode}</code>\n\n` +
        `Now, in Discord, run <code>/linkaccount code:${newCode}</code> (only you will see the reply).\n\n` +
        `<i>${escapeHtml(PRIVACY_NOTICE)}</i>`
      );
      return true;
    }

    // The code is a secret: remove it from the group right away (needs delete rights, best effort)
    if (!isPrivate) {
      try {
        await callTelegramApi("deleteMessage", { chat_id: chatId, message_id: msg.message_id });
      } catch {}
    }

    const result = redeemLinkCode(code, "telegram", msg.from.id);
    if (result.error) {
      await reply(`⚠️ ${escapeHtml(result.error)} Run <code>/linkaccount</code> in Discord to get a new code.`);
      return true;
    }

    completeLink(
      { id: result.pending.id, name: result.pending.name },
      { id: msg.from.id, username: msg.from.username || null, name: tgName }
    );
    await reply(
      `✅ Linked! Telegram <b>${escapeHtml(tgName || String(msg.from.id))}</b> ↔ Discord <b>${escapeHtml(result.pending.name)}</b>.\n` +
      `Mentions of you will now notify you on both platforms.\n\n<i>${escapeHtml(PRIVACY_NOTICE)}</i>`
    );
    return true;
  }

  if (command === "/unlinkaccount") {
    const link = msg.from ? findLinkByTelegramId(msg.from.id) : null;
    if (!link) {
      await reply("⚠️ Your Telegram account is not linked to any Discord account.");
      return true;
    }
    delete settings.accountLinks[link.discordId];
    saveSettings();
    await reply("✅ Your accounts have been unlinked.");
    return true;
  }

  // ------------------------------------------------------------------------
  // STRICT SECURITY & AUTHORIZATION CHECK:
  // Only the configured owner can execute ANY management commands!
  // ------------------------------------------------------------------------
  if (!ADMIN_COMMANDS.has(command)) return false; // not ours: treat as a normal message

  const senderId = msg.from ? msg.from.id : null;
  const senderUsername = msg.from?.username ? msg.from.username.toLowerCase() : "";

  const isAuthorized =
    (senderId && ALLOWED_ADMINS.includes(senderId)) ||
    (senderUsername && ALLOWED_USERNAMES.includes(senderUsername));

  if (!isAuthorized) {
    const senderDisplay = msg.from?.username ? `@${msg.from.username}` : `ID ${senderId}`;
    console.warn(`[SECURITY ALERT] Blocked unauthorized command "${command}" from ${senderDisplay} in chat ${chatId}:${threadId}`);
    await reply(
      `⛔ <b>Access Denied:</b> You are not authorized to execute bot configuration commands.\n` +
      `Only the authorized system owner can manage DiscordGram.`
    );
    return true; // Stop processing and drop command
  }

  if (command === "/status") {
    const count = Object.keys(channelMap).length;
    await reply(
      `🤖 <b>DiscordGram Status:</b>\n` +
      `• <b>Running on:</b> Xiaomi Termux (Node.js)\n` +
      `• <b>Version:</b> <code>${escapeHtml(await getVersion())}</code>\n` +
      `• <b>Mapped Channels:</b> ${count}\n` +
      `• <b>Excluded:</b> ${settings.excludedDiscord.length} Discord channels, ${settings.excludedTelegram.length} Telegram topics\n` +
      `• <b>Linked accounts:</b> ${Object.keys(settings.accountLinks).length}\n` +
      `• <b>Mode:</b> Outbound Long Polling (100% Secure)`
    );
    return true;
  }

  if (command === "/update") {
    await reply("⏳ Checking GitHub…");
    const result = await runUpdate(args[0]?.toLowerCase() === "check");
    await reply(escapeHtml(result.text));
    if (result.restart) {
      scheduleRestart({ chatId, threadId });
      await finalizeRestart();
    }
    return true;
  }

  if (command === "/channels" || command === "/list") {
    const entries = Object.entries(channelMap);
    if (entries.length === 0) {
      await reply("ℹ️ No channels are currently linked.");
      return true;
    }
    const lines = entries.map(([dcId, target], idx) => {
      const chanName = target.name || dcId;
      const dir = getDirection(target) === "both" ? "" : ` [${getDirection(target) === "dc2tg" ? "DC➔TG only" : "TG➔DC only"}]`;
      return `${idx + 1}. <b>#${escapeHtml(chanName)}</b> (<code>${dcId}</code>) ➔ Thread <code>${target.threadId || 0}</code>${dir}`;
    });
    await reply(`📋 <b>Linked Channels (${entries.length}):</b>\n\n${lines.join("\n")}`);
    return true;
  }

  if (command === "/sync" || command === "/link") {
    const channelId = args[0]?.trim();
    if (!channelId) {
      await reply("ℹ️ <b>Usage:</b> <code>/sync &lt;DISCORD_CHANNEL_ID&gt;</code>");
      return true;
    }

    if (isDiscordExcluded(channelId) || isTelegramExcluded(chatId, threadId)) {
      await reply("⏸ This channel or this topic is excluded. Use <code>/include</code> first.");
      return true;
    }

    // Attempt to fetch real channel name from Discord
    let chanName = `sync-${channelId}`;
    try {
      const chanRes = await fetch(`${DISCORD_API}/channels/${channelId}`, {
        headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
      });
      if (chanRes.ok) {
        const chanData = await chanRes.json();
        if (chanData.name) chanName = chanData.name;
      }
    } catch {}

    channelMap[channelId] = {
      chatId,
      threadId,
      name: chanName,
    };
    saveChannels();
    await reply(`✅ Channel <b>#${escapeHtml(chanName)}</b> (<code>${channelId}</code>) successfully linked to this topic!`);
    console.log(`[Config] Authorized sync: channel ${channelId} (${chanName}) linked to Telegram ${chatId}:${threadId} by @${senderUsername}`);
    return true;
  }

  // /exclude [DISCORD_CHANNEL_ID]  -> exclude this topic (no arg) or a Discord channel
  // /include [DISCORD_CHANNEL_ID]   -> lift the exclusion
  if (command === "/exclude" || command === "/include") {
    const on = command === "/exclude";
    const channelId = args[0]?.trim();
    if (channelId) {
      if (!/^\d{5,25}$/.test(channelId)) {
        await reply(`ℹ️ <b>Usage:</b> <code>${command} [DISCORD_CHANNEL_ID]</code>`);
        return true;
      }
      setDiscordExcluded(channelId, on);
      await reply(`${on ? "⏸ Excluded" : "▶️ Included"} Discord channel <code>${channelId}</code>.`);
    } else {
      setTelegramExcluded(chatId, threadId, on);
      await reply(`${on ? "⏸ This topic is now excluded from the bridge." : "▶️ This topic is included in the bridge again."}`);
    }
    return true;
  }

  // /direction [both|dc2tg|tg2dc]  (inside a linked topic)   /readonly = shortcut for dc2tg
  if (command === "/direction" || command === "/readonly") {
    const discordId = findDiscordChannelForTelegram(chatId, threadId);
    if (!discordId) {
      await reply("⚠️ This topic is not linked to any Discord channel.");
      return true;
    }
    const wanted = command === "/readonly" ? "dc2tg" : (args[0] || "").toLowerCase();
    if (!DIRECTION_LABELS[wanted]) {
      await reply(
        `ℹ️ Current: <b>${escapeHtml(DIRECTION_LABELS[getDirection(channelMap[discordId])])}</b>\n` +
        `<b>Usage:</b> <code>/direction both</code> · <code>/direction dc2tg</code> (Discord ➔ Telegram only) · <code>/direction tg2dc</code> (Telegram ➔ Discord only)\n` +
        `Shortcut: <code>/readonly</code> = dc2tg`
      );
      return true;
    }
    if (wanted === "both") delete channelMap[discordId].direction;
    else channelMap[discordId].direction = wanted;
    saveChannels();
    console.log(`[Config] Direction of ${discordId} set to ${wanted}`);
    await reply(`✅ ${escapeHtml(DIRECTION_LABELS[wanted])}`);
    return true;
  }

  if (command === "/excluded") {
    const dc = settings.excludedDiscord.map((id) => `• Discord <code>${id}</code>${channelMap[id]?.name ? ` (#${escapeHtml(channelMap[id].name)})` : ""}`);
    const tg = settings.excludedTelegram.map((k) => {
      const [c, t] = k.split(":");
      return `• Telegram <b>${escapeHtml(topicName(Number(c), Number(t)))}</b> (<code>${k}</code>)`;
    });
    const all = [...dc, ...tg];
    await reply(all.length ? `⏸ <b>Excluded (${all.length}):</b>\n${all.join("\n")}` : "ℹ️ Nothing is excluded.");
    return true;
  }

  if (command === "/unlink") {
    const discordId = findDiscordChannelForTelegram(chatId, threadId);
    if (discordId) {
      const removedName = channelMap[discordId]?.name || discordId;
      delete channelMap[discordId];
      saveChannels();
      await reply(`✅ Unlinked channel <b>#${escapeHtml(removedName)}</b> (<code>${discordId}</code>) from this topic.`);
      console.log(`[Config] Authorized unlink: channel ${discordId} unlinked by @${senderUsername}`);
      return true;
    } else {
      await reply("⚠️ This topic is not linked to any Discord channel.");
      return true;
    }
  }

  return false;
}

// --------------------------------------------------------------------------
// Discord Gateway WebSocket Connection
// --------------------------------------------------------------------------
const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  RESUME: 6,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
};

let discordWs = null;
let heartbeatTimer = null;
let heartbeatAcked = true;
let lastSeq = null;
let sessionId = null;
let resumeUrl = null;
let reconnectAttempts = 0;
let reconnectTimer = null;

// Close codes after which reconnecting is pointless (bad token, bad intents...)
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer); // also clears an interval
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function connectDiscordGateway() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  stopHeartbeat();

  // Detach the previous socket first so its late "close" event cannot trigger a second reconnect
  const previous = discordWs;
  discordWs = null;
  try { previous?.close(); } catch {}

  const canResume = !!(sessionId && resumeUrl && lastSeq !== null);
  console.log(`🌐 Connecting to Discord Gateway WebSocket${canResume ? " (resuming session)" : ""}...`);
  const ws = new WebSocket(canResume ? `${resumeUrl}/?v=10&encoding=json` : GATEWAY_URL);
  discordWs = ws;

  ws.addEventListener("open", () => {
    if (ws === discordWs) console.log("✅ Discord Gateway WebSocket connected!");
  });

  ws.addEventListener("message", (event) => {
    if (ws !== discordWs) return;
    try {
      handleDiscordGatewayMessage(JSON.parse(event.data));
    } catch (err) {
      console.error("Error parsing Gateway message:", err);
    }
  });

  ws.addEventListener("close", (event) => {
    if (ws !== discordWs) return; // an old socket we already replaced
    console.warn(`⚠️ Discord Gateway closed (code ${event.code}). Reconnecting...`);
    scheduleReconnect(event.code);
  });

  ws.addEventListener("error", () => {
    // A "close" event always follows; it handles the reconnection
    if (ws === discordWs) console.error("Discord Gateway socket error");
  });
}

function scheduleReconnect(code) {
  stopHeartbeat();
  if (FATAL_CLOSE_CODES.has(code)) {
    console.error(`❌ Discord Gateway closed with fatal code ${code} (check the token / intents). Not reconnecting.`);
    return;
  }
  if (code === 4007 || code === 4009) {
    sessionId = null;
    resumeUrl = null;
    lastSeq = null;
  }
  if (reconnectTimer) return;
  const backoff = Math.min(30000, 1000 * 2 ** reconnectAttempts);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(connectDiscordGateway, backoff);
}

/** Abandons the current socket (even a half-dead one that never emits "close") and reconnects */
function dropDiscordConnection(reason, keepSession = true) {
  console.warn(`⚠️ Discord Gateway: ${reason}. Reconnecting...`);
  stopHeartbeat();
  const ws = discordWs;
  discordWs = null;
  try { ws?.close(); } catch {}
  if (!keepSession) {
    sessionId = null;
    resumeUrl = null;
    lastSeq = null;
  }
  scheduleReconnect(0);
}

function sendDiscord(payload) {
  if (discordWs && discordWs.readyState === WebSocket.OPEN) discordWs.send(JSON.stringify(payload));
}

function handleDiscordGatewayMessage(msg) {
  if (msg.s !== null && msg.s !== undefined) {
    lastSeq = msg.s;
  }

  switch (msg.op) {
    case OP.HELLO: {
      const interval = msg.d.heartbeat_interval;
      console.log(`💓 Discord Heartbeat interval: ${interval}ms`);
      heartbeatAcked = true;

      // If the previous beat was never acknowledged the connection is dead (typical after the phone lost network)
      const beat = () => {
        if (!heartbeatAcked) {
          dropDiscordConnection("no heartbeat ACK, the connection is dead");
          return;
        }
        heartbeatAcked = false;
        sendDiscord({ op: OP.HEARTBEAT, d: lastSeq });
      };
      stopHeartbeat();
      heartbeatTimer = setTimeout(() => {
        beat();
        heartbeatTimer = setInterval(beat, interval);
      }, interval * Math.random());

      if (sessionId && lastSeq !== null) {
        sendDiscord({ op: OP.RESUME, d: { token: DISCORD_BOT_TOKEN, session_id: sessionId, seq: lastSeq } });
      } else {
        sendDiscord({
          op: OP.IDENTIFY,
          d: {
            token: DISCORD_BOT_TOKEN,
            intents: (1 << 0) | (1 << 9) | (1 << 15), // GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
            properties: {
              os: "android",
              browser: "discordgram-termux",
              device: "xiaomi",
            },
          },
        });
      }
      break;
    }

    case OP.HEARTBEAT: {
      sendDiscord({ op: OP.HEARTBEAT, d: lastSeq });
      break;
    }

    case OP.HEARTBEAT_ACK: {
      heartbeatAcked = true;
      break;
    }

    case OP.RECONNECT: {
      dropDiscordConnection("Discord asked to reconnect");
      break;
    }

    case OP.INVALID_SESSION: {
      // d === true: the session can still be resumed; otherwise start from scratch
      dropDiscordConnection("invalid session", msg.d === true);
      break;
    }

    case OP.DISPATCH: {
      if (msg.t === "READY") {
        sessionId = msg.d.session_id;
        resumeUrl = msg.d.resume_gateway_url;
        reconnectAttempts = 0;
      } else if (msg.t === "RESUMED") {
        reconnectAttempts = 0;
        console.log("✅ Discord session resumed, no events were lost.");
      }
      handleDiscordDispatch(msg.t, msg.d);
      break;
    }
  }
}

let discordAppId = null;
const autoCreating = new Map(); // channelId -> Promise<target|null>, avoids duplicate topics on message bursts

async function autoCreateTopicFor(channelId) {
  if (autoCreating.has(channelId)) return autoCreating.get(channelId);
  const job = (async () => {
    try {
      console.log(`[Auto-topic] New channel ${channelId} detected, creating Telegram topic...`);
      const chanRes = await fetch(`${DISCORD_API}/channels/${channelId}`, {
        headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
      });
      if (!chanRes.ok) return null;
      const chanData = await chanRes.json();
      const topic = chanData.name || `channel-${channelId}`;
      const newTopic = await createTelegramForumTopic(DEFAULT_TELEGRAM_CHAT_ID, topic);
      const target = { chatId: DEFAULT_TELEGRAM_CHAT_ID, threadId: newTopic.threadId, name: topic };
      channelMap[channelId] = target;
      saveChannels();
      console.log(`[Auto-topic] Created topic "${topic}" (Thread ID: ${newTopic.threadId})`);
      return target;
    } catch (err) {
      console.error("Auto-topic error:", err.message);
      return null;
    } finally {
      autoCreating.delete(channelId);
    }
  })();
  autoCreating.set(channelId, job);
  return job;
}

async function handleDiscordDispatch(eventType, data) {
  if (eventType === "READY") {
    console.log(`🤖 Logged in to Discord as @${data.user?.username} (ID: ${data.user?.id})`);
    discordAppId = data.application?.id || data.user?.id;
    registerDiscordCommands().catch((err) => console.error("Could not register slash commands:", err.message));
    return;
  }

  if (eventType === "INTERACTION_CREATE") {
    handleDiscordInteraction(data).catch((err) => console.error("Interaction error:", err));
    return;
  }

  if (eventType === "MESSAGE_CREATE") {
    // Ignore bots and webhooks (avoids looping our own messages!)
    if (data.author?.bot || data.webhook_id) {
      return;
    }

    const channelId = data.channel_id;
    if (isDiscordExcluded(channelId)) return;

    let target = findTelegramTargetForDiscord(channelId);

    // Auto-create topic if channel not mapped and auto-create enabled
    if (!target && AUTO_CREATE_TOPICS && DEFAULT_TELEGRAM_CHAT_ID) {
      target = await autoCreateTopicFor(channelId);
    }

    if (!target) return;
    if (isTelegramExcluded(target.chatId, target.threadId)) return;
    if (getDirection(target) === "tg2dc") return;

    const authorName = data.author?.global_name || data.author?.username || "DiscordUser";
    const replyQuote = formatDiscordReplyQuote(data.referenced_message);

    try {
      const content = (data.content || "").length > 3500 ? data.content.slice(0, 3500) + "…" : data.content || "";
      const renderCtx = await buildDiscordRenderContext(content, data);
      const bodyHtml = discordToTelegramHtml(content, renderCtx);
      const result = await sendToTelegram(
        target.chatId,
        target.threadId,
        bodyHtml,
        authorName,
        replyQuote,
        data.attachments || []
      );
      console.log(
        `[DC -> TG] Forwarded message from @${authorName} to Telegram ${target.chatId}:${target.threadId} ` +
        `(${result.uploaded} uploaded, ${result.linked} as link)`
      );
    } catch (err) {
      console.error(`[DC -> TG Error]:`, err.message);
    }
  }

  if (eventType === "CHANNEL_DELETE") {
    if (channelMap[data.id]) {
      console.log(`[Channel Delete] Unmapping deleted channel ${data.id}`);
      delete channelMap[data.id];
      saveChannels();
    }
  }
}

// --------------------------------------------------------------------------
// Self-update from GitHub (owner only, via /update on Telegram or Discord)
// --------------------------------------------------------------------------
// Data (config.json, channels.json, settings.json) is git-ignored, so pulling never touches it;
// it is also copied to backups/ before every update.
const RESTART_NOTICE_FILE = path.join(__dirname, "restart-notice.json");
const BACKUP_DIR = path.join(__dirname, "backups");
let updateInProgress = false;

function git(args, cwd) {
  return execFileAsync("git", args, {
    cwd,
    timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).then((r) => r.stdout.trim());
}

async function getVersion() {
  try {
    return await git(["rev-parse", "--short", "HEAD"], __dirname);
  } catch {
    return "unknown (not a git clone)";
  }
}

function backupDataFiles() {
  const dir = path.join(BACKUP_DIR, new Date().toISOString().replace(/[:.]/g, "-"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of [CONFIG_FILE, CHANNELS_FILE, SETTINGS_FILE]) {
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, path.basename(f)));
    try { fs.chmodSync(path.join(dir, path.basename(f)), 0o600); } catch {}
  }
  // Keep only the 10 newest backups
  const old = fs.readdirSync(BACKUP_DIR).sort().slice(0, -10);
  for (const d of old) fs.rmSync(path.join(BACKUP_DIR, d), { recursive: true, force: true });
  return dir;
}

/** Returns { text, restart }. Never throws; on any problem nothing is left half-updated. */
async function runUpdate(checkOnly) {
  if (updateInProgress) return { text: "⏳ An update is already running.", restart: false };
  updateInProgress = true;
  try {
    let root;
    try {
      root = await git(["rev-parse", "--show-toplevel"], __dirname);
    } catch {
      return { text: "⚠️ This installation is not a git clone, so it cannot self-update. Clone the repository on the device first.", restart: false };
    }

    const dirty = await git(["status", "--porcelain", "--untracked-files=no"], root);
    if (dirty) return { text: `⚠️ Tracked files were modified locally, update cancelled:\n${dirty.slice(0, 500)}`, restart: false };

    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], root);
    if (branch === "HEAD") return { text: "⚠️ Detached HEAD, update cancelled.", restart: false };

    await git(["fetch", "--quiet", "origin", branch], root);
    const oldHead = await git(["rev-parse", "HEAD"], root);
    const remoteHead = await git(["rev-parse", `origin/${branch}`], root);

    if (oldHead === remoteHead) return { text: `✅ Already up to date (${oldHead.slice(0, 7)}).`, restart: false };

    if (Number(await git(["rev-list", "--count", `${remoteHead}..HEAD`], root)) > 0) {
      return { text: "⚠️ This device has local commits that are not on GitHub; update cancelled.", restart: false };
    }

    const log = await git(["log", "--oneline", "--no-decorate", "-n", "10", `HEAD..${remoteHead}`], root);
    if (checkOnly) {
      return { text: `⬆️ Update available (${oldHead.slice(0, 7)} → ${remoteHead.slice(0, 7)}):\n${log}\n\nRun /update to install it.`, restart: false };
    }

    const backupPath = backupDataFiles();
    await git(["merge", "--ff-only", remoteHead], root);

    // Refuse to restart into code that does not even parse: roll back instead
    try {
      await execFileAsync(process.execPath, ["--check", __filename], { timeout: 30000 });
    } catch (err) {
      await git(["reset", "--hard", oldHead], root); // only tracked files; data files are untouched
      return { text: `❌ The new version failed its syntax check, rolled back to ${oldHead.slice(0, 7)}. Nothing was restarted.\n${redact(err.message).slice(0, 300)}`, restart: false };
    }

    console.log(`[Update] ${oldHead.slice(0, 7)} -> ${remoteHead.slice(0, 7)} (data backup: ${backupPath})`);
    return {
      text: `✅ Updated ${oldHead.slice(0, 7)} → ${remoteHead.slice(0, 7)}:\n${log}\n\nData preserved. Restarting…\n(If it does not come back, roll back with: git reset --hard ${oldHead.slice(0, 7)})`,
      restart: true,
    };
  } catch (err) {
    return { text: `❌ Update failed, nothing was changed: ${redact(err.message).slice(0, 400)}`, restart: false };
  } finally {
    updateInProgress = false;
  }
}

function scheduleRestart(notice) {
  if (!notice?.chatId) return;
  try {
    fs.writeFileSync(RESTART_NOTICE_FILE, JSON.stringify(notice), { mode: 0o600 });
  } catch {}
}

/** After a restart, tells whoever asked for the update that the new version is up */
async function sendRestartNotice() {
  if (!fs.existsSync(RESTART_NOTICE_FILE)) return;
  try {
    const notice = JSON.parse(fs.readFileSync(RESTART_NOTICE_FILE, "utf-8"));
    fs.unlinkSync(RESTART_NOTICE_FILE);
    await sendTelegramText(notice.chatId, notice.threadId, `🚀 DiscordGram restarted — version <code>${escapeHtml(await getVersion())}</code>`);
  } catch (err) {
    console.warn("Could not send restart notice:", err.message);
  }
}

/** Acknowledges handled Telegram updates (so the /update message is not replayed) and restarts the process */
async function finalizeRestart() {
  try {
    await fetch(`${TELEGRAM_API}/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${tgOffset}&timeout=0&limit=1`);
  } catch {}
  console.log("♻️ Restarting DiscordGram…");
  try { discordWs?.close(); } catch {}
  // Under pm2 any exit is followed by an automatic restart; otherwise start a detached copy
  if (process.env.pm_id === undefined) {
    const child = spawn(process.execPath, [__filename], { detached: true, stdio: "ignore", cwd: __dirname });
    child.unref();
  }
  process.exit(0);
}

// --------------------------------------------------------------------------
// Discord Slash Commands & Interactive Panel
// --------------------------------------------------------------------------
async function registerDiscordCommands() {
  if (!discordAppId) return;
  const commands = [
    {
      name: "panel",
      description: "Choose which channels sync with which Telegram topics (owner only)",
      default_member_permissions: "0",
    },
    {
      name: "linkaccount",
      description: "Link your Discord and Telegram accounts so mentions reach you on both",
      options: [
        { type: 3, name: "code", description: "Code the Telegram bot gave you (leave empty to get a code from here)", required: false },
      ],
    },
    {
      name: "update",
      description: "Update the bot from GitHub and restart it (owner only)",
      default_member_permissions: "0",
      options: [{ type: 5, name: "check", description: "Only check for updates, do not install", required: false }],
    },
    {
      name: "unlinkaccount",
      description: "Unlink your Discord account from your Telegram account",
    },
  ];
  const url = DISCORD_GUILD_ID
    ? `${DISCORD_API}/applications/${discordAppId}/guilds/${DISCORD_GUILD_ID}/commands`
    : `${DISCORD_API}/applications/${discordAppId}/commands`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  if (!res.ok) {
    throw new Error(`${res.status} ${await res.text()} (the bot must be invited with the "applications.commands" scope)`);
  }
  console.log("✅ Discord slash commands registered: /panel, /update, /linkaccount, /unlinkaccount");
}

async function discordInteractionCallback(inter, type, data) {
  const res = await fetch(`${DISCORD_API}/interactions/${inter.id}/${inter.token}/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type, data }),
  });
  if (!res.ok) console.error(`Interaction callback failed: ${res.status} ${await res.text()}`);
}

const EPHEMERAL = 64;
const clip = (str, n) => (String(str).length > n ? String(str).slice(0, n - 1) + "…" : String(str));

function isDiscordOwner(userId) {
  return !!OWNER_DISCORD_ID && String(userId) === OWNER_DISCORD_ID;
}

const guildChannelCache = new Map(); // guildId -> { at, list }

async function getGuildTextChannels(guildId) {
  const cached = guildChannelCache.get(guildId);
  if (cached && Date.now() - cached.at < 30000) return cached.list;

  const res = await fetch(`${DISCORD_API}/guilds/${guildId}/channels`, {
    headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
  });
  if (!res.ok) throw new Error(`Could not list channels: ${res.status}`);
  const all = await res.json();
  const categoryPos = new Map(all.filter((c) => c.type === 4).map((c) => [c.id, c.position]));
  const list = all
    .filter((c) => c.type === 0 || c.type === 5)
    .sort(
      (a, b) =>
        (categoryPos.get(a.parent_id) ?? -1) - (categoryPos.get(b.parent_id) ?? -1) || a.position - b.position
    );
  guildChannelCache.set(guildId, { at: Date.now(), list });
  return list;
}

function channelStatus(channelId) {
  const target = channelMap[channelId];
  const excluded = isDiscordExcluded(channelId) || (target && isTelegramExcluded(target.chatId, target.threadId));
  if (excluded) return { icon: "⏸", text: target ? `excluded (${topicName(target.chatId, target.threadId)})` : "excluded" };
  if (target) {
    const dir = getDirection(target);
    const arrow = dir === "dc2tg" ? "➔ (one-way)" : dir === "tg2dc" ? "⬅ (one-way)" : "➔";
    return { icon: "✅", text: `${arrow} ${topicName(target.chatId, target.threadId)}` };
  }
  return { icon: "➖", text: "not synced" };
}

const PANEL_PAGE_SIZE = 25;

async function renderPanelPage(guildId, page, notice) {
  const channels = await getGuildTextChannels(guildId);
  const pages = Math.max(1, Math.ceil(channels.length / PANEL_PAGE_SIZE));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = channels.slice(page * PANEL_PAGE_SIZE, (page + 1) * PANEL_PAGE_SIZE);

  const lines = slice.map((ch) => {
    const st = channelStatus(ch.id);
    return `${st.icon} \`#${ch.name}\` ${st.text}`;
  });

  const components = [];
  if (slice.length > 0) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `p:sel:${page}`,
          placeholder: "Select a channel to configure…",
          options: slice.map((ch) => {
            const st = channelStatus(ch.id);
            return {
              label: clip(`#${ch.name}`, 100),
              value: ch.id,
              description: clip(`${st.icon} ${st.text}`, 100),
            };
          }),
        },
      ],
    });
  }
  components.push({
    type: 1,
    components: [
      { type: 2, style: 2, label: "◀", custom_id: `p:page:${page - 1}`, disabled: page === 0 },
      { type: 2, style: 2, label: "🔄 Refresh", custom_id: `p:refresh:${page}` },
      { type: 2, style: 2, label: "▶", custom_id: `p:page:${page + 1}`, disabled: page >= pages - 1 },
    ],
  });

  return {
    embeds: [
      {
        title: "DiscordGram — Channel sync",
        description: `${notice ? `**${notice}**\n\n` : ""}${lines.join("\n") || "No text channels found."}`,
        color: 0x5865f2,
        footer: { text: `Page ${page + 1}/${pages} • ${channels.length} channels` },
      },
    ],
    components,
  };
}

async function renderChannelDetail(guildId, channelId, page, notice) {
  const channels = await getGuildTextChannels(guildId);
  const ch = channels.find((c) => c.id === channelId);
  const name = ch ? ch.name : channelMap[channelId]?.name || channelId;
  const target = channelMap[channelId];
  const excluded = isDiscordExcluded(channelId);
  const st = channelStatus(channelId);

  const fields = [
    { name: "Status", value: `${st.icon} ${st.text}`, inline: true },
    {
      name: "Telegram topic",
      value: target ? `${topicName(target.chatId, target.threadId)} (\`${tgKey(target.chatId, target.threadId)}\`)` : "—",
      inline: true,
    },
  ];

  const buttons = [
    { type: 2, style: 3, label: "🆕 Create topic & sync", custom_id: `p:new:${channelId}:${page}`, disabled: !!target || !DEFAULT_TELEGRAM_CHAT_ID },
    { type: 2, style: 4, label: "🔌 Unlink", custom_id: `p:unlink:${channelId}:${page}`, disabled: !target },
    excluded
      ? { type: 2, style: 1, label: "▶️ Include", custom_id: `p:inc:${channelId}:${page}` }
      : { type: 2, style: 2, label: "⏸ Exclude", custom_id: `p:exc:${channelId}:${page}` },
    { type: 2, style: 2, label: "⬅ Back", custom_id: `p:page:${page}` },
  ];
  const components = [{ type: 1, components: buttons }];

  if (target) {
    const current = getDirection(target);
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `p:dir:${channelId}:${page}`,
          placeholder: "Direction",
          options: [
            { label: "Both ways", value: "both", description: "Discord ⇄ Telegram", default: current === "both" },
            { label: "Discord ➔ Telegram only", value: "dc2tg", description: "Telegram is read-only (announcements)", default: current === "dc2tg" },
            { label: "Telegram ➔ Discord only", value: "tg2dc", description: "Discord messages are not forwarded", default: current === "tg2dc" },
          ],
        },
      ],
    });
  }

  // Known topics (the Bot API cannot list topics, so these are the ones the bot has seen) that are still free
  const taken = new Set(Object.values(channelMap).map((t) => tgKey(t.chatId, t.threadId)));
  const free = Object.entries(settings.topics)
    .filter(([key]) => key.startsWith(`${DEFAULT_TELEGRAM_CHAT_ID}:`) && !taken.has(key))
    .slice(0, 25);
  if (free.length > 0) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `p:link:${channelId}:${page}`,
          placeholder: "Link to an existing topic…",
          options: free.map(([key, label]) => ({ label: clip(label, 100), value: key })),
        },
      ],
    });
  }

  return {
    embeds: [
      {
        title: `#${name}`,
        description: notice ? `**${notice}**` : undefined,
        fields,
        color: excluded ? 0x99aab5 : target ? 0x57f287 : 0xfee75c,
      },
    ],
    components,
  };
}

async function handleDiscordInteraction(inter) {
  const user = inter.member?.user || inter.user;
  if (!user) return;
  const reply = (content) =>
    discordInteractionCallback(inter, 4, { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } });

  // ---------------- Slash commands ----------------
  if (inter.type === 2) {
    const name = inter.data?.name;

    if (name === "panel") {
      if (!isDiscordOwner(user.id)) {
        console.warn(`[SECURITY ALERT] Blocked /panel from Discord user ${user.id}`);
        return reply("⛔ Only the owner of this bridge can use this command.");
      }
      const guildId = inter.guild_id || DISCORD_GUILD_ID;
      if (!guildId) return reply("⚠️ Use this command inside the server.");
      const payload = await renderPanelPage(guildId, 0);
      return discordInteractionCallback(inter, 4, { ...payload, flags: EPHEMERAL });
    }

    if (name === "update") {
      if (!isDiscordOwner(user.id)) {
        console.warn(`[SECURITY ALERT] Blocked /update from Discord user ${user.id}`);
        return reply("⛔ Only the owner of this bridge can use this command.");
      }
      const checkOnly = !!inter.data?.options?.find((o) => o.name === "check")?.value;
      // Deferred ephemeral reply: git can take longer than Discord's 3 seconds
      await discordInteractionCallback(inter, 5, { flags: EPHEMERAL });
      const result = await runUpdate(checkOnly);
      await fetch(`${DISCORD_API}/webhooks/${inter.application_id || discordAppId}/${inter.token}/messages/@original`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: clip(result.text, 1900), allowed_mentions: { parse: [] } }),
      }).catch(() => {});
      if (result.restart) {
        scheduleRestart({ chatId: OWNER_TELEGRAM_ID, threadId: 0 });
        await finalizeRestart();
      }
      return;
    }

    if (name === "linkaccount") {
      const discordName = user.global_name || user.username;
      const given = String(inter.data?.options?.find((o) => o.name === "code")?.value || "").trim().toUpperCase();

      // With a code generated by the Telegram bot: complete the link
      if (given) {
        const result = redeemLinkCode(given, "discord", user.id);
        if (result.error) return reply(`⚠️ ${result.error} Send /linkaccount to the Telegram bot (in a private chat) to get a new code.`);
        completeLink(
          { id: user.id, name: discordName },
          { id: result.pending.id, username: result.pending.username, name: result.pending.name }
        );
        return reply(
          `✅ Linked with Telegram ${result.pending.username ? "@" + result.pending.username : result.pending.name}. ` +
          `Mentions of you will now notify you on both platforms.\n\n*${PRIVACY_NOTICE}*`
        );
      }

      // Without a code: generate one (the reply is ephemeral, only this user sees it)
      const existing = settings.accountLinks[user.id];
      const code = createLinkCode({ platform: "discord", id: user.id, name: discordName });
      return reply(
        (existing ? `ℹ️ You are already linked to Telegram ${existing.telegramUsername ? "@" + existing.telegramUsername : existing.telegramName}. A new link will replace it.\n\n` : "") +
        `🔗 Your link code (valid 10 minutes):\n\`\`\`\n${code}\n\`\`\`\n` +
        `Now send this to the Telegram bot — best in a **private chat with the bot**:\n\`/linkaccount ${code}\`\n\n*${PRIVACY_NOTICE}*`
      );
    }

    if (name === "unlinkaccount") {
      if (!settings.accountLinks[user.id]) return reply("⚠️ Your Discord account is not linked to any Telegram account.");
      delete settings.accountLinks[user.id];
      saveSettings();
      return reply("✅ Your accounts have been unlinked.");
    }
    return;
  }

  // ---------------- Panel components ----------------
  if (inter.type === 3) {
    const customId = inter.data?.custom_id || "";
    if (!customId.startsWith("p:")) return;

    if (!isDiscordOwner(user.id)) {
      console.warn(`[SECURITY ALERT] Blocked panel interaction from Discord user ${user.id}`);
      return reply("⛔ Only the owner of this bridge can use this panel.");
    }

    const guildId = inter.guild_id || DISCORD_GUILD_ID;
    const [, action, a1, a2] = customId.split(":");
    const update = (payload) => discordInteractionCallback(inter, 7, payload);

    try {
      if (action === "page" || action === "refresh") {
        if (action === "refresh") guildChannelCache.delete(guildId);
        return update(await renderPanelPage(guildId, Number(a1) || 0));
      }

      if (action === "sel") {
        return update(await renderChannelDetail(guildId, inter.data.values[0], Number(a1) || 0));
      }

      const channelId = a1;
      const page = Number(a2) || 0;
      let notice = "";

      if (action === "new") {
        if (channelMap[channelId]) {
          notice = "Already synced.";
        } else {
          const channels = await getGuildTextChannels(guildId);
          const chName = channels.find((c) => c.id === channelId)?.name || `channel-${channelId}`;
          const topic = await createTelegramForumTopic(DEFAULT_TELEGRAM_CHAT_ID, chName);
          channelMap[channelId] = { chatId: DEFAULT_TELEGRAM_CHAT_ID, threadId: topic.threadId, name: chName };
          saveChannels();
          setDiscordExcluded(channelId, false);
          notice = `Created topic "${topic.name}" and synced.`;
          console.log(`[Panel] Channel ${channelId} synced with new topic ${topic.threadId}`);
        }
      } else if (action === "link") {
        const key = inter.data.values[0];
        const [c, t] = key.split(":").map(Number);
        const owner = findDiscordChannelForTelegram(c, t);
        if (owner && owner !== channelId) {
          notice = "That topic is already linked to another channel.";
        } else {
          const channels = await getGuildTextChannels(guildId);
          const chName = channels.find((x) => x.id === channelId)?.name || `channel-${channelId}`;
          channelMap[channelId] = { chatId: c, threadId: t, name: chName };
          saveChannels();
          setDiscordExcluded(channelId, false);
          setTelegramExcluded(c, t, false);
          notice = `Linked to topic "${topicName(c, t)}".`;
          console.log(`[Panel] Channel ${channelId} linked to topic ${key}`);
        }
      } else if (action === "unlink") {
        delete channelMap[channelId];
        saveChannels();
        // Excluded too, otherwise auto-create would immediately make a new topic on the next message
        setDiscordExcluded(channelId, true);
        notice = "Unlinked and excluded (the Telegram topic was kept).";
        console.log(`[Panel] Channel ${channelId} unlinked`);
      } else if (action === "dir") {
        const wanted = inter.data.values[0];
        if (!channelMap[channelId] || !DIRECTION_LABELS[wanted]) {
          notice = "Link the channel to a topic first.";
        } else {
          if (wanted === "both") delete channelMap[channelId].direction;
          else channelMap[channelId].direction = wanted;
          saveChannels();
          notice = DIRECTION_LABELS[wanted];
          console.log(`[Panel] Direction of ${channelId} set to ${wanted}`);
        }
      } else if (action === "exc") {
        setDiscordExcluded(channelId, true);
        notice = "Channel excluded: nothing is forwarded in either direction.";
      } else if (action === "inc") {
        setDiscordExcluded(channelId, false);
        notice = "Channel included again.";
      } else {
        return;
      }

      return update(await renderChannelDetail(guildId, channelId, page, notice));
    } catch (err) {
      console.error("Panel error:", err);
      return reply(`⚠️ ${clip(err.message, 300)}`);
    }
  }
}

// --------------------------------------------------------------------------
// Start Everything
// --------------------------------------------------------------------------
if (IS_MAIN) {
  // A request without an explicit timeout could hang forever on a dead network (Android Doze, wifi drops)
  const rawFetch = globalThis.fetch;
  globalThis.fetch = (url, opts = {}) =>
    rawFetch(url, opts.signal ? opts : { ...opts, signal: AbortSignal.timeout(60000) });

  // Keep the bridge alive on unexpected errors instead of dying silently
  process.on("unhandledRejection", (err) => console.error("Unhandled rejection:", err));
  process.on("uncaughtException", (err) => console.error("Uncaught exception:", err));

  // Termux: ask Android to keep the CPU awake (harmless no-op anywhere else)
  execFile("termux-wake-lock", [], () => {});

  startTelegramPolling();
  connectDiscordGateway();

  process.on("SIGINT", () => {
    console.log("Shutting down DiscordGram...");
    discordWs?.close();
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    console.log("Shutting down DiscordGram...");
    discordWs?.close();
    process.exit(0);
  });
} else {
  module.exports = { channelMap, handleTelegramIncomingMessage, handleDiscordDispatch, connectDiscordGateway, handleDiscordGatewayMessage, runUpdate, createLinkCode, redeemLinkCode, completeLink, sendToTelegram, discordToTelegramHtml, telegramMentionsToDiscord, plainifyDiscordText, attachmentKind, stripHtml, settings };
}
