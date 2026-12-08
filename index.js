const http = require('http');
const { randomUUID } = require('crypto');
const { WebSocketServer } = require('ws');
const { Client, GatewayIntentBits, ActivityType, SlashCommandBuilder, Events, MessageFlags, REST, Routes } = require('discord.js');
require('dotenv').config();

const DISCORD_TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const APPLICATION_ID = (process.env.APPLICATION_ID || process.env.DISCORD_CLIENT_ID || '').trim();
let CHANNEL_ID = (process.env.DISCORD_CHANNEL_ID || "1578013922127118346").trim();
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || "1556238231572320406";
const WS_PORT = Number(process.env.PORT || process.env.WS_PORT || 19131);
const PREFIX = "!";

let activeSocket = null;
let client = null;

function hasAdminRole(target, roleId) {
  if (!roleId) return true;
  const roles = target?.member?.roles;
  if (!roles) return false;
  if (Array.isArray(roles)) return roles.includes(roleId);
  return Boolean(roles.cache?.has?.(roleId));
}

function sendMcCommand(commandLine) {
  if (!activeSocket || activeSocket.readyState !== 1) return false;
  activeSocket.send(JSON.stringify({
    header: {
      version: 1,
      requestId: randomUUID(),
      messageType: 'commandRequest',
      messagePurpose: 'commandRequest'
    },
    body: {
      version: 1,
      commandLine,
      origin: { type: 'player' }
    }
  }));
  return true;
}

// HTTPヘルスチェック + Bedrock WebSocketサーバー (/connect で接続)
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', wsConnected: Boolean(activeSocket), botReady: Boolean(client && client.isReady()) }));
});

const wss = new WebSocketServer({ server });

server.listen(WS_PORT, '0.0.0.0', () => {
  console.log(`[CraftCord WS] マイクラからの /connect を待機中: ws://0.0.0.0:${WS_PORT}`);
});

wss.on('connection', (ws) => {
  console.log('[CraftCord WS] Minecraftワールドが接続しました！');
  activeSocket = ws;

  ws.send(JSON.stringify({
    header: {
      version: 1,
      requestId: randomUUID(),
      messageType: 'commandRequest',
      messagePurpose: 'subscribe'
    },
    body: { eventName: 'PlayerMessage' }
  }));

  ws.on('message', async (raw) => {
    try {
      const pkt = JSON.parse(raw.toString());
      if (pkt.header?.eventName === 'PlayerMessage') {
        const sender = pkt.body?.sender;
        const msg = pkt.body?.message;
        if (!sender || sender === '外部' || !msg) return;
        if (!client || !client.isReady()) return;

        const channel = await resolveTargetChannel();
        if (!channel || !channel.isTextBased()) return;

        const formatted = "**{{player}}**: {{message}}"
          .replace('{{player}}', sender)
          .replace('{{message}}', msg);
        await channel.send({ content: formatted, allowedMentions: { parse: [] } });
      }
    } catch (e) {
      console.error('[WS Parse Error]', e);
    }
  });

  ws.on('close', () => {
    console.log('[CraftCord WS] Minecraftとの接続が切断されました');
    if (activeSocket === ws) activeSocket = null;
  });
});

function buildSlashCommands() {
  const list = [
    new SlashCommandBuilder().setName('status').setDescription('MinecraftとのWebSocket接続状態を確認'),
    new SlashCommandBuilder()
      .setName('say')
      .setDescription('マイクラのゲーム内チャットへメッセージを送信')
      .addStringOption((opt) => opt.setName('message').setDescription('送信するメッセージ').setRequired(true)),
    new SlashCommandBuilder()
      .setName('mc')
      .setDescription('マイクラへコマンドを遠隔実行')
      .addStringOption((opt) => opt.setName('command').setDescription('実行するマイクラコマンド').setRequired(true)),
        new SlashCommandBuilder().setName("players").setDescription("マイクラのオンラインプレイヤー一覧を表示"),
        new SlashCommandBuilder().setName("day").setDescription("マイクラの世界を朝にする"),
        new SlashCommandBuilder().setName("weather").setDescription("マイクラの天気を晴れにする")
  ];
  return list.map((cmd) => cmd.toJSON());
}

async function registerSlashCommandsForGuild(guild, slashCommands, appId) {
  const targetAppId = APPLICATION_ID || appId || guild.client.application?.id || guild.client.user?.id;
  try {
    if (targetAppId && DISCORD_TOKEN) {
      const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
      await rest.put(Routes.applicationGuildCommands(targetAppId, guild.id), { body: slashCommands });
    } else {
      await guild.commands.set(slashCommands);
    }
    console.log(`[CraftCord Bot] "${guild.name}" にスラッシュコマンド ${slashCommands.length}件 を即時登録しました (App ID: ${targetAppId})`);
  } catch (err) {
    if (err?.code === 50001 || String(err?.message || '').includes('Missing Access')) {
      console.error(`[CraftCord 警告] "${guild.name}" にスラッシュコマンドを登録できません (Missing Access)。Developer Portal > OAuth2 > URL Generator で「bot」と「applications.commands」の両方にチェックを入れてBotを再招待してください。`);
    } else {
      console.warn(`[CraftCord Slash Command Warn] (${guild.name})`, err?.message || err);
    }
  }
}

async function resolveTargetChannel() {
  if (!client || !client.isReady()) return null;
  if (CHANNEL_ID && CHANNEL_ID !== '123456789012345678') {
    const existing = await client.channels.fetch(CHANNEL_ID).catch(() => null);
    if (existing && existing.isTextBased()) return existing;
  }
  const candidates = [];
  for (const guild of client.guilds.cache.values()) {
    for (const ch of guild.channels.cache.values()) {
      if (!ch.isTextBased() || ch.isThread() || !('send' in ch)) continue;
      const perms = client.user ? ch.permissionsFor(client.user) : null;
      if (perms && (!perms.has('ViewChannel') || !perms.has('SendMessages'))) continue;
      candidates.push(ch);
    }
  }
  const picked =
    candidates.find((c) => /minecraft|mc|bridge|discord|craft/i.test(c.name || '')) ||
    candidates.find((c) => /general|一般|雑談|chat/i.test(c.name || '')) ||
    candidates[0];
  if (picked) {
    CHANNEL_ID = picked.id;
    console.log(`[CraftCord Bot] 連携チャンネルを自動選択しました: #${picked.name} (${picked.id})`);
  }
  return picked || null;
}

function createDiscordClient(withMessageContent) {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages];
  if (withMessageContent) intents.push(GatewayIntentBits.MessageContent);

  const c = new Client({ intents });

  c.on(Events.Error, (err) => {
    console.error('[CraftCord Bot Client Error]', err?.message || err);
  });

  c.once(Events.ClientReady, async () => {
    await c.application?.fetch().catch(() => null);
    let resolvedAppId = APPLICATION_ID || c.application?.id || c.user.id;
    if (DISCORD_TOKEN) {
      try {
        const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
        const appInfo = await rest.get(Routes.oauth2CurrentApplication()).catch(() => null);
        if (appInfo?.id && !APPLICATION_ID) resolvedAppId = appInfo.id;
        if (appInfo?.interactions_endpoint_url) {
          console.error(`[CraftCord 警告] Developer Portalの「Interactions Endpoint URL」(${appInfo.interactions_endpoint_url})が設定されています！空欄にしないとスラッシュコマンドが「アプリケーションが応答しません」になります。`);
        }
      } catch {}
    }
    console.log(`[CraftCord Bot] ログイン完了: ${c.user.tag} / App ID: ${resolvedAppId} (${withMessageContent ? '通常モード' : 'セーフモード: MessageContentなし'})`);
    c.user.setActivity('Minecraft Bedrock', { type: ActivityType.Watching });

    await resolveTargetChannel();

    const slashCommands = buildSlashCommands();
    if (resolvedAppId && DISCORD_TOKEN) {
      try {
        const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
        const globalRes = await rest.put(Routes.applicationCommands(resolvedAppId), { body: slashCommands });
        console.log(`[CraftCord Bot] グローバルAppコマンド ${Array.isArray(globalRes) ? globalRes.length : slashCommands.length}件 を登録しました`);
      } catch (gErr) {
        console.warn('[CraftCord Global Command Warn]', gErr?.message || gErr);
      }
    }
    for (const guild of c.guilds.cache.values()) {
      await registerSlashCommandsForGuild(guild, slashCommands, resolvedAppId);
    }
  });

  c.on(Events.GuildCreate, async (guild) => {
    await resolveTargetChannel();
    await registerSlashCommandsForGuild(guild, buildSlashCommands(), APPLICATION_ID || c.application?.id || c.user?.id);
  });

  c.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    console.log(`[CraftCord Bot] コマンド受信: /${interaction.commandName} (by ${interaction.user.tag})`);

    try {
      if (interaction.commandName === 'status') {
        return await interaction.reply(activeSocket ? '🟢 MinecraftワールドとWebSocket接続中です！' : '🔴 Minecraftワールドは未接続です。ゲーム内で /connect を実行してください。');
      }

      if (interaction.commandName === 'say') {
        const msgText = interaction.options.getString('message', true).replace(/\n/g, ' ').slice(0, 200);
        const author = interaction.member?.displayName || interaction.user.username;
        const text = "§9[Discord] §f<{{user}}> {{message}}"
          .replace('{{user}}', author)
          .replace('{{message}}', msgText);
        const ok = sendMcCommand(`tellraw @a ${JSON.stringify({ rawtext: [{ text }] })}`);
        return await interaction.reply(ok ? `💬 マイクラへ送信しました: ${msgText}` : '⚠️ マイクラが未接続です。');
      }

      if (interaction.commandName === 'mc') {
        if (!hasAdminRole(interaction, ADMIN_ROLE_ID)) {
          return await interaction.reply({ content: '⛔ このコマンドは管理者ロール限定です。', flags: MessageFlags.Ephemeral });
        }
        const mcCmd = interaction.options.getString('command', true);
        const ok = sendMcCommand(mcCmd);
        return await interaction.reply(ok ? `✅ 送信: [${mcCmd}]` : '⚠️ マイクラが未接続です。');
      }

    if (interaction.commandName === "players") {
      
      sendMcCommand("list");
      return interaction.reply("現在オンラインのプレイヤーを確認しました！");
    }

    if (interaction.commandName === "day") {
      if (!hasAdminRole(interaction, ADMIN_ROLE_ID)) {
        return interaction.reply({ content: '⛔ このコマンドは管理者ロール限定です。', flags: MessageFlags.Ephemeral });
      }
      sendMcCommand("time set day");
      return interaction.reply("☀️ マイクラの世界を昼間に変更しました！");
    }

    if (interaction.commandName === "weather") {
      if (!hasAdminRole(interaction, ADMIN_ROLE_ID)) {
        return interaction.reply({ content: '⛔ このコマンドは管理者ロール限定です。', flags: MessageFlags.Ephemeral });
      }
      sendMcCommand("weather clear");
      return interaction.reply("🌤️ 天気を晴れにしました！");
    }

      return await interaction.reply({
        content: `⚠️ コマンド /${interaction.commandName} は現在のBOT設定で無効または未定義です。`,
        flags: MessageFlags.Ephemeral
      });
    } catch (err) {
      console.error(`[CraftCord Slash Error] /${interaction.commandName}:`, err);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: '⚠️ コマンド処理中にエラーが発生しました。', flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
  });

  c.on(Events.MessageCreate, async (message) => {
    if (message.author.bot) return;

    if (message.content.startsWith(PREFIX)) {
      const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
      const cmdName = (args.shift() || '').toLowerCase();

      if (cmdName === 'status') {
        return message.reply(activeSocket ? '🟢 MinecraftワールドとWebSocket接続中です！' : '🔴 Minecraftワールドは未接続です。ゲーム内で /connect を実行してください。');
      }

      if (cmdName === 'cmd' || cmdName === 'mc') {
        if (!hasAdminRole(message, ADMIN_ROLE_ID)) {
          return message.reply('⛔ このコマンドは管理者ロール限定です。');
        }
        const mcCmd = args.join(' ');
        if (!mcCmd) return message.reply(`使い方: ${PREFIX}cmd <マイクラコマンド>`);
        const ok = sendMcCommand(mcCmd);
        return message.reply(ok ? `✅ 送信: [${mcCmd}]` : '⚠️ マイクラが未接続です。');
      }

    if (cmdName === "players") {
      
      sendMcCommand("list");
      return message.reply("現在オンラインのプレイヤーを確認しました！");
    }

    if (cmdName === "day") {
      if (!hasAdminRole(message, ADMIN_ROLE_ID)) {
        return message.reply('⛔ このコマンドは管理者ロール限定です。');
      }
      sendMcCommand("time set day");
      return message.reply("☀️ マイクラの世界を昼間に変更しました！");
    }

    if (cmdName === "weather") {
      if (!hasAdminRole(message, ADMIN_ROLE_ID)) {
        return message.reply('⛔ このコマンドは管理者ロール限定です。');
      }
      sendMcCommand("weather clear");
      return message.reply("🌤️ 天気を晴れにしました！");
    }
      return;
    }

    if (message.channelId === CHANNEL_ID && message.content.trim()) {
      const author = message.member?.displayName || message.author.username;
      const text = "§9[Discord] §f<{{user}}> {{message}}"
        .replace('{{user}}', author)
        .replace('{{message}}', message.content.replace(/\n/g, ' ').slice(0, 200));
      sendMcCommand(`tellraw @a ${JSON.stringify({ rawtext: [{ text }] })}`);
    }
  });

  return c;
}

async function loginBot() {
  if (!DISCORD_TOKEN || DISCORD_TOKEN.includes('ここに')) {
    console.error('[CraftCord Error] DISCORD_TOKEN が設定されていません。Railwayの Variables または .env に設定してください。');
    return;
  }
  client = createDiscordClient(true);
  try {
    await client.login(DISCORD_TOKEN);
  } catch (err) {
    if (String(err?.message || err).includes('disallowed intents')) {
      console.warn('============================================================');
      console.warn('[CraftCord 警告] MESSAGE CONTENT INTENT がOFFのため「セーフモード」で再接続します！');
      console.warn('・通常チャット同期や !コマンド を使うには Discord Developer Portal > Bot > MESSAGE CONTENT INTENT をONにして保存してください。');
      console.warn('・セーフモード中も マイクラ→Discord通知 と スラッシュコマンド(/status, /say, /mc) は利用できます。');
      console.warn('============================================================');
      try { client.destroy(); } catch {}
      client = createDiscordClient(false);
      await client.login(DISCORD_TOKEN).catch((e2) => console.error('[CraftCord Login Error]', e2));
    } else {
      console.error('[CraftCord Login Error]', err);
    }
  }
}

loginBot();
