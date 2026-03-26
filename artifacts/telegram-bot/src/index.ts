import { Telegraf, Context } from "telegraf";
import axios from "axios";
import path from "path";
import { uploadToMega, uploadUrlToMega, downloadFromMega, isMegaUrl, isDirectUrl } from "./mega.js";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  throw new Error("TELEGRAM_BOT_TOKEN must be set");
}

const bot = new Telegraf(token);

const WELCOME_MESSAGE = `👋 Welcome to the Mega.nz File Bot!

I can upload and download files from Mega.nz — including files up to *2 GB*.

📤 *Upload to Mega.nz*
• Send a file (up to 50 MB via Telegram)
• Send a direct download URL for files up to 2 GB

📥 *Download from Mega.nz*
Send a Mega.nz link and I will download and send it back to you.

Use /help to see all commands.`;

const HELP_MESSAGE = `📋 *Commands & Usage*

/start - Show welcome message
/help - Show this help message

📤 *Upload a file (up to 50 MB)*
Send any file directly to this chat:
• Documents, photos, videos, audio, voice

📤 *Upload via URL (up to 2 GB)*
Send a direct download link, e.g.:
  \`https://example.com/bigfile.zip\`
The bot will stream it directly to Mega.nz.

📥 *Download from Mega*
Send a Mega.nz link:
• \`https://mega.nz/file/XXXXXXXX#YYYYYYYY\`
• \`https://mega.nz/folder/XXXXXXXX#YYYYYYYY\`

⚠️ *Limits*
• Direct file upload: 50 MB (Telegram limit)
• URL upload: up to 2 GB
• Mega download → Telegram: up to 50 MB`;

const TELEGRAM_FILE_LIMIT_MB = 50;
const URL_UPLOAD_LIMIT_MB = 2048;

async function downloadTelegramFile(
  fileId: string,
  ctx: Context
): Promise<{ buffer: Buffer; filename: string }> {
  const file = await ctx.telegram.getFile(fileId);
  const filePath = file.file_path;

  if (!filePath) {
    throw new Error("Could not get file path from Telegram");
  }

  const fileUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const response = await axios.get(fileUrl, {
    responseType: "arraybuffer",
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  });
  const buffer = Buffer.from(response.data);
  const filename = filePath.split("/").pop() || "file";
  return { buffer, filename };
}

function extractMegaUrls(text: string): string[] {
  const regex = /https?:\/\/(www\.)?mega\.nz\/(#|file\/|folder\/)[^\s]+/g;
  return text.match(regex) || [];
}

function extractDirectUrls(text: string): string[] {
  const urls = text.match(/https?:\/\/[^\s]+/g) || [];
  return urls.filter((u) => !isMegaUrl(u));
}

function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const base = path.basename(u.pathname);
    return base && base !== "/" ? decodeURIComponent(base) : `upload_${Date.now()}`;
  } catch {
    return `upload_${Date.now()}`;
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

bot.start((ctx) => {
  ctx.replyWithMarkdown(WELCOME_MESSAGE);
});

bot.help((ctx) => {
  ctx.replyWithMarkdown(HELP_MESSAGE);
});

async function handleTelegramFileUpload(
  ctx: Context,
  fileId: string,
  originalFilename: string
) {
  const statusMsg = await ctx.reply("⏳ Downloading file from Telegram...");

  try {
    const { buffer, filename } = await downloadTelegramFile(fileId, ctx);
    const finalFilename = originalFilename || filename;
    const sizeMB = buffer.length / (1024 * 1024);

    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `⬆️ Uploading *${finalFilename}* (${sizeMB.toFixed(2)} MB) to Mega.nz...`,
      { parse_mode: "Markdown" }
    );

    const megaLink = await uploadToMega(buffer, finalFilename);

    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `✅ *Upload complete!*\n\n📁 File: \`${finalFilename}\`\n📦 Size: ${sizeMB.toFixed(2)} MB\n🔗 Link: ${megaLink}`,
      { parse_mode: "Markdown" }
    );
  } catch (err: any) {
    console.error("Upload error:", err);
    const msg = err?.message || "Unknown error";
    const hint = msg.toLowerCase().includes("too big") || msg.toLowerCase().includes("file is too large")
      ? "\n\n💡 Tip: For files over 50 MB, send a direct download URL instead."
      : "";
    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `❌ Upload failed: ${msg}${hint}`
    );
  }
}

async function handleUrlUpload(ctx: Context, url: string) {
  const filename = filenameFromUrl(url);
  const statusMsg = await ctx.reply(`⏳ Checking URL...`);

  try {
    let headSize: number | undefined;
    try {
      const head = await axios.head(url, { timeout: 15000 });
      const cl = head.headers["content-length"];
      if (cl) headSize = parseInt(cl, 10);
    } catch {
    }

    if (headSize !== undefined) {
      const sizeMB = headSize / (1024 * 1024);
      if (sizeMB > URL_UPLOAD_LIMIT_MB) {
        await ctx.telegram.editMessageText(
          ctx.chat!.id,
          statusMsg.message_id,
          undefined,
          `❌ File is too large (${formatSize(headSize)}). Maximum supported size is 2 GB.`
        );
        return;
      }
      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `⬆️ Streaming *${filename}* (${formatSize(headSize)}) to Mega.nz...`,
        { parse_mode: "Markdown" }
      );
    } else {
      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `⬆️ Streaming *${filename}* to Mega.nz...`,
        { parse_mode: "Markdown" }
      );
    }

    let lastUpdate = Date.now();
    const megaLink = await uploadUrlToMega(url, filename, async (downloaded, total) => {
      const now = Date.now();
      if (now - lastUpdate < 5000) return;
      lastUpdate = now;
      const pct = ((downloaded / total) * 100).toFixed(1);
      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `⬆️ Uploading *${filename}*...\n${formatSize(downloaded)} / ${formatSize(total)} (${pct}%)`,
        { parse_mode: "Markdown" }
      ).catch(() => {});
    });

    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `✅ *Upload complete!*\n\n📁 File: \`${filename}\`${headSize ? `\n📦 Size: ${formatSize(headSize)}` : ""}\n🔗 Link: ${megaLink}`,
      { parse_mode: "Markdown" }
    );
  } catch (err: any) {
    console.error("URL upload error:", err);
    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `❌ Upload failed: ${err.message || "Unknown error"}`
    );
  }
}

bot.on("document", async (ctx) => {
  const doc = ctx.message.document;
  const fileSizeMB = (doc.file_size ?? 0) / (1024 * 1024);
  if (fileSizeMB > TELEGRAM_FILE_LIMIT_MB) {
    await ctx.reply(
      `❌ This file is too large (${fileSizeMB.toFixed(1)} MB) to transfer via Telegram.\n\n💡 To upload files over 50 MB, send a *direct download URL* instead.`,
      { parse_mode: "Markdown" }
    );
    return;
  }
  await handleTelegramFileUpload(ctx, doc.file_id, doc.file_name || "document");
});

bot.on("photo", async (ctx) => {
  const photos = ctx.message.photo;
  const largest = photos[photos.length - 1];
  const caption = ctx.message.caption;
  const filename = caption
    ? `${caption.replace(/[^a-z0-9]/gi, "_")}.jpg`
    : `photo_${Date.now()}.jpg`;
  await handleTelegramFileUpload(ctx, largest.file_id, filename);
});

bot.on("video", async (ctx) => {
  const video = ctx.message.video;
  const fileSizeMB = (video.file_size ?? 0) / (1024 * 1024);
  if (fileSizeMB > TELEGRAM_FILE_LIMIT_MB) {
    await ctx.reply(
      `❌ This video is too large (${fileSizeMB.toFixed(1)} MB) to transfer via Telegram.\n\n💡 To upload files over 50 MB, send a *direct download URL* instead.`,
      { parse_mode: "Markdown" }
    );
    return;
  }
  const filename = video.file_name || `video_${Date.now()}.mp4`;
  await handleTelegramFileUpload(ctx, video.file_id, filename);
});

bot.on("audio", async (ctx) => {
  const audio = ctx.message.audio;
  const filename =
    audio.file_name ||
    (audio.title ? `${audio.title}.mp3` : `audio_${Date.now()}.mp3`);
  await handleTelegramFileUpload(ctx, audio.file_id, filename);
});

bot.on("voice", async (ctx) => {
  const voice = ctx.message.voice;
  await handleTelegramFileUpload(ctx, voice.file_id, `voice_${Date.now()}.ogg`);
});

bot.on("video_note", async (ctx) => {
  const note = ctx.message.video_note;
  await handleTelegramFileUpload(ctx, note.file_id, `video_note_${Date.now()}.mp4`);
});

bot.on("text", async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith("/")) return;

  const megaUrls = extractMegaUrls(text);
  const directUrls = extractDirectUrls(text);

  if (megaUrls.length === 0 && directUrls.length === 0) {
    await ctx.replyWithMarkdown(
      `💡 Send me a file or a direct download URL to upload to Mega.nz, or paste a Mega.nz link to download.\n\nUse /help for more info.`
    );
    return;
  }

  for (const url of directUrls) {
    await handleUrlUpload(ctx, url);
  }

  for (const url of megaUrls) {
    const statusMsg = await ctx.reply(`⏳ Fetching file info from Mega.nz...`);

    try {
      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `⬇️ Downloading from Mega.nz...`
      );

      const { buffer, filename } = await downloadFromMega(url);
      const fileSizeMB = buffer.length / (1024 * 1024);

      if (fileSizeMB > 2048) {
        await ctx.telegram.editMessageText(
          ctx.chat!.id,
          statusMsg.message_id,
          undefined,
          `❌ File is too large (${fileSizeMB.toFixed(1)} MB). Maximum supported size is 2 GB.`
        );
        continue;
      }

      if (fileSizeMB > TELEGRAM_FILE_LIMIT_MB) {
        await ctx.telegram.editMessageText(
          ctx.chat!.id,
          statusMsg.message_id,
          undefined,
          `❌ File downloaded (${fileSizeMB.toFixed(1)} MB) but Telegram limits sending files to 50 MB.\n\nThe file is already on Mega.nz — use the original link to access it.`
        );
        continue;
      }

      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `📤 Sending *${filename}* (${fileSizeMB.toFixed(2)} MB)...`,
        { parse_mode: "Markdown" }
      );

      await ctx.replyWithDocument(
        { source: buffer, filename },
        { caption: `📁 ${filename}` }
      );

      await ctx.telegram.deleteMessage(ctx.chat!.id, statusMsg.message_id);
    } catch (err: any) {
      console.error("Download error:", err);
      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `❌ Download failed: ${err.message || "Unknown error"}`
      );
    }
  }
});

bot.catch((err, ctx) => {
  console.error("Bot error:", err);
  ctx.reply("❌ An unexpected error occurred. Please try again.").catch(() => {});
});

bot.launch().then(() => {
  console.log("✅ Telegram bot is running!");
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
