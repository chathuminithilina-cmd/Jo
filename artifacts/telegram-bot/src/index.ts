import { Telegraf, Context } from "telegraf";
import axios from "axios";
import { uploadToMega, downloadFromMega, isMegaUrl } from "./mega.js";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  throw new Error("TELEGRAM_BOT_TOKEN must be set");
}

const bot = new Telegraf(token);

const WELCOME_MESSAGE = `👋 Welcome to the Mega.nz File Bot!

I can help you upload and download files from Mega.nz.

📤 *Upload to Mega.nz*
Send me any file (document, photo, video, audio) and I will upload it to your Mega.nz account and give you a shareable link.

📥 *Download from Mega.nz*
Send me a Mega.nz link and I will download the file and send it to you.

Use /help to see all commands.`;

const HELP_MESSAGE = `📋 *Commands & Usage*

/start - Show welcome message
/help - Show this help message

📤 *Upload a file*
Simply send any file to this chat. Supported types:
• Documents & files (any format)
• Photos
• Videos
• Audio & music
• Voice messages

📥 *Download from Mega*
Send a Mega.nz link in this format:
• https://mega.nz/file/XXXXXXXX#YYYYYYYY
• https://mega.nz/folder/XXXXXXXX#YYYYYYYY

⚠️ *Limits*
• Telegram bots can handle files up to 50MB
• Large downloads may take a moment`;

async function downloadTelegramFile(
  fileId: string,
  ctx: Context
): Promise<{ buffer: Buffer; filename: string; mimeType?: string }> {
  const file = await ctx.telegram.getFile(fileId);
  const filePath = file.file_path;

  if (!filePath) {
    throw new Error("Could not get file path from Telegram");
  }

  const fileUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const response = await axios.get(fileUrl, { responseType: "arraybuffer" });
  const buffer = Buffer.from(response.data);

  const filename = filePath.split("/").pop() || "file";
  return { buffer, filename };
}

function extractMegaUrls(text: string): string[] {
  const regex = /https?:\/\/(www\.)?mega\.nz\/(#|file\/|folder\/)[^\s]+/g;
  return text.match(regex) || [];
}

bot.start((ctx) => {
  ctx.replyWithMarkdown(WELCOME_MESSAGE);
});

bot.help((ctx) => {
  ctx.replyWithMarkdown(HELP_MESSAGE);
});

async function handleFileUpload(
  ctx: Context,
  fileId: string,
  originalFilename: string
) {
  const statusMsg = await ctx.reply("⏳ Downloading file from Telegram...");

  try {
    const { buffer, filename } = await downloadTelegramFile(fileId, ctx);
    const finalFilename = originalFilename || filename;

    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `⬆️ Uploading *${finalFilename}* to Mega.nz...`,
      { parse_mode: "Markdown" }
    );

    const megaLink = await uploadToMega(buffer, finalFilename);

    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `✅ *Upload complete!*\n\n📁 File: \`${finalFilename}\`\n🔗 Link: ${megaLink}`,
      { parse_mode: "Markdown" }
    );
  } catch (err: any) {
    console.error("Upload error:", err);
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
  await handleFileUpload(ctx, doc.file_id, doc.file_name || "document");
});

bot.on("photo", async (ctx) => {
  const photos = ctx.message.photo;
  const largest = photos[photos.length - 1];
  const caption = ctx.message.caption;
  const filename = caption
    ? `${caption.replace(/[^a-z0-9]/gi, "_")}.jpg`
    : `photo_${Date.now()}.jpg`;
  await handleFileUpload(ctx, largest.file_id, filename);
});

bot.on("video", async (ctx) => {
  const video = ctx.message.video;
  const filename = video.file_name || `video_${Date.now()}.mp4`;
  await handleFileUpload(ctx, video.file_id, filename);
});

bot.on("audio", async (ctx) => {
  const audio = ctx.message.audio;
  const filename =
    audio.file_name ||
    (audio.title ? `${audio.title}.mp3` : `audio_${Date.now()}.mp3`);
  await handleFileUpload(ctx, audio.file_id, filename);
});

bot.on("voice", async (ctx) => {
  const voice = ctx.message.voice;
  const filename = `voice_${Date.now()}.ogg`;
  await handleFileUpload(ctx, voice.file_id, filename);
});

bot.on("video_note", async (ctx) => {
  const note = ctx.message.video_note;
  const filename = `video_note_${Date.now()}.mp4`;
  await handleFileUpload(ctx, note.file_id, filename);
});

bot.on("text", async (ctx) => {
  const text = ctx.message.text;

  if (text.startsWith("/")) return;

  const megaUrls = extractMegaUrls(text);

  if (megaUrls.length === 0) {
    await ctx.replyWithMarkdown(
      `💡 Send me a file to upload it to Mega.nz, or paste a Mega.nz link to download it.\n\nUse /help for more info.`
    );
    return;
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

      if (fileSizeMB > 50) {
        await ctx.telegram.editMessageText(
          ctx.chat!.id,
          statusMsg.message_id,
          undefined,
          `❌ File is too large (${fileSizeMB.toFixed(1)} MB). Telegram bots can only send files up to 50 MB.`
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

      await ctx.telegram.deleteMessage(
        ctx.chat!.id,
        statusMsg.message_id
      );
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
