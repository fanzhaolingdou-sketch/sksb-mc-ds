const express = require('express');
const { Client, GatewayIntentBits, EmbedBuilder, ActivityType } = require('discord.js');
require('dotenv').config();

const DISCORD_TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID || "123456789012345678";
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || "";
const BRIDGE_PORT = Number(process.env.PORT || process.env.BRIDGE_PORT || 3001);
const SECRET = process.env.CRAFTCORD_SECRET || "craftcord_secret_key_change_me";
const PREFIX = "!";

// マイクラ側がポーリングで受け取るキュー
const messageQueue = [];
const commandQueue = [];
let onlinePlayers = [];

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.once('ready', () => {
  console.log(`[CraftCord Bot] ログイン完了: ${client.user.tag}`);
  client.user.setActivity('Minecraft Bedrock', { type: ActivityType.Watching });
});

// Discord -> マイクラ
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  // コマンド処理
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
      if (ADMIN_ROLE_ID && !message.member?.roles.cache.has(ADMIN_ROLE_ID)) {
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
      if (ADMIN_ROLE_ID && !message.member?.roles.cache.has(ADMIN_ROLE_ID)) {
        return message.reply('⛔ このコマンドは管理者ロール限定です。');
      }
      commandQueue.push({ requestId: Date.now().toString(), command: "time set day", requestedBy: message.author.tag });
      return message.reply("☀️ マイクラの世界を昼間に変更しました！");
    }

    if (cmdName === "weather") {
      if (ADMIN_ROLE_ID && !message.member?.roles.cache.has(ADMIN_ROLE_ID)) {
        return message.reply('⛔ このコマンドは管理者ロール限定です。');
      }
      commandQueue.push({ requestId: Date.now().toString(), command: "weather clear", requestedBy: message.author.tag });
      return message.reply("🌤️ 天気を晴れにしました！");
    }
    return;
  }

  // 通常チャットをマイクラへ転送
  if (message.channelId === CHANNEL_ID && message.content.trim()) {
    messageQueue.push({
      author: message.member?.displayName || message.author.username,
      content: message.content.replace(/\n/g, ' ').slice(0, 200)
    });
  }
});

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
    const channel = await client.channels.fetch(CHANNEL_ID);
    if (!channel || !channel.isTextBased()) {
      return res.status(404).json({ error: 'Discord channel not found' });
    }

    if (data.type === 'chat') {
      const formatted = "**{{player}}**: {{message}}"
        .replace('{{player}}', data.player)
        .replace('{{message}}', data.message);
      await channel.send({ content: formatted, allowedMentions: { parse: [] } });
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
    botReady: client.isReady(),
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

if (!DISCORD_TOKEN || DISCORD_TOKEN.includes('ここに')) {
  console.error('[CraftCord Error] DISCORD_TOKEN が設定されていません。Railwayの Variables または .env に設定してください。');
} else {
  client.login(DISCORD_TOKEN).catch((err) => {
    console.error('[CraftCord Login Error]', err);
  });
}
