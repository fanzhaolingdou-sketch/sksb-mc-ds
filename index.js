const express = require('express');
const { Client, GatewayIntentBits, EmbedBuilder, ActivityType, SlashCommandBuilder, Events, MessageFlags, REST, Routes } = require('discord.js');
require('dotenv').config();

const DISCORD_TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const APPLICATION_ID = (process.env.APPLICATION_ID || process.env.DISCORD_CLIENT_ID || '').trim();
let CHANNEL_ID = (process.env.DISCORD_CHANNEL_ID || "1578013922127118346").trim();
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || "";
const BRIDGE_PORT = Number(process.env.PORT || process.env.BRIDGE_PORT || 3001);
const SECRET = process.env.CRAFTCORD_SECRET || "craftcord_secret_key_change_me";
const PREFIX = "!";

// マイクラ側がポーリングで受け取るキュー
const messageQueue = [];
const commandQueue = [];
let onlinePlayers = [];
let client = null;

function hasAdminRole(target, roleId) {
  if (!roleId) return true;
  const roles = target?.member?.roles;
  if (!roles) return false;
  if (Array.isArray(roles)) return roles.includes(roleId);
  return Boolean(roles.cache?.has?.(roleId));
}

function buildSlashCommands() {
  const list = [
    new SlashCommandBuilder().setName('status').setDescription('Minecraft 統合版サーバーステータスを確認'),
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
    // 1. グローバルAppコマンドを登録 (Botプロフィール「サポートしているコマンド」反映用)
    if (resolvedAppId && DISCORD_TOKEN) {
      try {
        const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
        const globalRes = await rest.put(Routes.applicationCommands(resolvedAppId), { body: slashCommands });
        console.log(`[CraftCord Bot] グローバルAppコマンド ${Array.isArray(globalRes) ? globalRes.length : slashCommands.length}件 を登録しました`);
      } catch (gErr) {
        console.warn('[CraftCord Global Command Warn]', gErr?.message || gErr);
      }
    }
    // 2. 全サーバーへも即時反映 (待ち時間なしで / コマンドを使えるようにする)
    for (const guild of c.guilds.cache.values()) {
      await registerSlashCommandsForGuild(guild, slashCommands, resolvedAppId);
    }
  });

  c.on(Events.GuildCreate, async (guild) => {
    await resolveTargetChannel();
    await registerSlashCommandsForGuild(guild, buildSlashCommands(), APPLICATION_ID || c.application?.id || c.user?.id);
  });

  // スラッシュコマンド処理
  c.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    console.log(`[CraftCord Bot] コマンド受信: /${interaction.commandName} (by ${interaction.user.tag})`);

    try {
      if (interaction.commandName === 'status') {
        const embed = new EmbedBuilder()
          .setTitle('Minecraft 統合版サーバーステータス')
          .setColor(0x10b981)
          .addFields(
            { name: 'オンライン人数', value: `${onlinePlayers.length} 人`, inline: true },
            { name: 'プレイヤー', value: onlinePlayers.length ? onlinePlayers.join(', ') : 'なし', inline: false }
          )
          .setTimestamp();
        return await interaction.reply({ embeds: [embed] });
      }

      if (interaction.commandName === 'say') {
        const text = interaction.options.getString('message', true).replace(/\n/g, ' ').slice(0, 200);
        const author = interaction.member?.displayName || interaction.user.username;
        messageQueue.push({ author, content: text });
        return await interaction.reply(`💬 マイクラへ送信しました: ${text}`);
      }

      if (interaction.commandName === 'mc') {
        if (!hasAdminRole(interaction, ADMIN_ROLE_ID)) {
          return await interaction.reply({ content: '⛔ このコマンドは管理者ロール限定です。', flags: MessageFlags.Ephemeral });
        }
        const mcCmd = interaction.options.getString('command', true);
        commandQueue.push({
          requestId: Date.now().toString(),
          command: mcCmd,
          requestedBy: interaction.user.tag
        });
        return await interaction.reply(`⏳ マイクラへコマンド送信予約: [${mcCmd}]`);
      }

    if (interaction.commandName === "players") {
      
      commandQueue.push({ requestId: Date.now().toString(), command: "list", requestedBy: interaction.user.tag });
      return interaction.reply("現在オンラインのプレイヤーを確認しました！");
    }

    if (interaction.commandName === "day") {
      if (!hasAdminRole(interaction, ADMIN_ROLE_ID)) {
        return interaction.reply({ content: '⛔ このコマンドは管理者ロール限定です。', flags: MessageFlags.Ephemeral });
      }
      commandQueue.push({ requestId: Date.now().toString(), command: "time set day", requestedBy: interaction.user.tag });
      return interaction.reply("☀️ マイクラの世界を昼間に変更しました！");
    }

    if (interaction.commandName === "weather") {
      if (!hasAdminRole(interaction, ADMIN_ROLE_ID)) {
        return interaction.reply({ content: '⛔ このコマンドは管理者ロール限定です。', flags: MessageFlags.Ephemeral });
      }
      commandQueue.push({ requestId: Date.now().toString(), command: "weather clear", requestedBy: interaction.user.tag });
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

  // プレフィックスコマンド & 通常チャット転送 (MessageContent ON時)
  c.on(Events.MessageCreate, async (message) => {
    if (message.author.bot) return;

    if (message.content.startsWith(PREFIX)) {
      const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
      const cmdName = (args.shift() || '').toLowerCase();

      if (cmdName === 'status') {
        const embed = new EmbedBuilder()
          .setTitle('Minecraft 統合版サーバーステータス')
          .setColor(0x10b981)
          .addFields(
            { name: 'オンライン人数', value: `${onlinePlayers.length} 人`, inline: true },
            { name: 'プレイヤー', value: onlinePlayers.length ? onlinePlayers.join(', ') : 'なし', inline: false }
          )
          .setTimestamp();
        return message.reply({ embeds: [embed] });
      }

      if (cmdName === 'cmd' || cmdName === 'mc') {
        if (!hasAdminRole(message, ADMIN_ROLE_ID)) {
          return message.reply('⛔ このコマンドは管理者ロール限定です。');
        }
        const mcCmd = args.join(' ');
        if (!mcCmd) return message.reply(`使い方: ${PREFIX}cmd <マイクラコマンド>`);
        commandQueue.push({
          requestId: Date.now().toString(),
          command: mcCmd,
          requestedBy: message.author.tag
        });
        return message.reply(`⏳ マイクラへコマンド送信予約: [${mcCmd}]`);
      }

    if (cmdName === "players") {
      
      commandQueue.push({ requestId: Date.now().toString(), command: "list", requestedBy: message.author.tag });
      return message.reply("現在オンラインのプレイヤーを確認しました！");
    }

    if (cmdName === "day") {
      if (!hasAdminRole(message, ADMIN_ROLE_ID)) {
        return message.reply('⛔ このコマンドは管理者ロール限定です。');
      }
      commandQueue.push({ requestId: Date.now().toString(), command: "time set day", requestedBy: message.author.tag });
      return message.reply("☀️ マイクラの世界を昼間に変更しました！");
    }

    if (cmdName === "weather") {
      if (!hasAdminRole(message, ADMIN_ROLE_ID)) {
        return message.reply('⛔ このコマンドは管理者ロール限定です。');
      }
      commandQueue.push({ requestId: Date.now().toString(), command: "weather clear", requestedBy: message.author.tag });
      return message.reply("🌤️ 天気を晴れにしました！");
    }
      return;
    }

    if (message.channelId === CHANNEL_ID && message.content.trim()) {
      messageQueue.push({
        author: message.member?.displayName || message.author.username,
        content: message.content.replace(/\n/g, ' ').slice(0, 200)
      });
    }
  });

  return c;
}

// Express HTTP ブリッジサーバー (BDSアドオン @minecraft/server-net からの受信)
const app = express();
app.use(express.json());

function verifySecret(req, res, next) {
  if (req.headers['x-craftcord-secret'] !== SECRET) {
    return res.status(401).json({ error: 'Invalid CraftCord secret' });
  }
  next();
}

app.post('/api/mc-event', verifySecret, async (req, res) => {
  const data = req.body;
  try {
    const channel = await resolveTargetChannel();
    if (!channel || !channel.isTextBased()) {
      return res.status(404).json({ error: 'Discord channel not found' });
    }

    if (data.type === 'chat') {
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setAuthor({ name: data.player })
            .setDescription(data.message)
            .setColor(0x3b82f6)
            .setTimestamp()
        ],
        allowedMentions: { parse: [] }
      });
    } else if (data.type === 'join') {
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setDescription(`🟢 **${data.player}** がサーバーに参加しました`)
            .setColor(0x10b981)
        ]
      });
    } else if (data.type === 'leave') {
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setDescription(`🔴 **${data.player}** がサーバーから退出しました`)
            .setColor(0xef4444)
        ]
      });
    } else if (data.type === 'death') {
      const coords = data.coords ? ` (X:${data.coords.x}, Y:${data.coords.y}, Z:${data.coords.z})` : '';
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setDescription(`💀 **${data.player}** が死亡しました (${data.cause})${coords}`)
            .setColor(0xf59e0b)
        ]
      });
    } else if (data.type === 'custom') {
      await channel.send({
        embeds: [
          new EmbedBuilder()
            .setTitle('📢 ゲーム内通知')
            .setDescription(String(data.message || ''))
            .setFooter({ text: `Source: ${data.source || 'Server'}` })
            .setColor(0x6366f1)
        ]
      });
    } else if (data.type === 'command_result') {
      if (data.error) {
        await channel.send(`⚠️ コマンドエラー ([${data.command}]): ${data.error}`);
      } else {
        await channel.send(`✅ コマンド実行完了 ([${data.command}]) - 成功数: ${data.successCount}`);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[Bridge Error]', err);
    res.status(500).json({ error: String(err) });
  }
});

// Railway等ホスティング環境用ヘルスチェック
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    botReady: Boolean(client && client.isReady()),
    onlinePlayers
  });
});

// アドオン側のポーリングに応答し、保留中のチャット・コマンドを返す
app.post('/api/poll', verifySecret, (req, res) => {
  if (Array.isArray(req.body?.players)) {
    onlinePlayers = req.body.players;
  }
  const messages = messageQueue.splice(0, 10);
  const commands = commandQueue.splice(0, 5);
  res.json({ messages, commands });
});

app.listen(BRIDGE_PORT, '0.0.0.0', () => {
  console.log(`[CraftCord Bridge] HTTP API待機中: http://0.0.0.0:${BRIDGE_PORT}`);
});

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
