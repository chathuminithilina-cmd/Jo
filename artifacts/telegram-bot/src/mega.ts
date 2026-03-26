import { Storage, File } from "megajs";
import { Readable } from "stream";

let storageInstance: Storage | null = null;

export async function getMegaStorage(): Promise<Storage> {
  if (storageInstance) return storageInstance;

  const email = process.env.MEGA_EMAIL;
  const password = process.env.MEGA_PASSWORD;

  if (!email || !password) {
    throw new Error("MEGA_EMAIL and MEGA_PASSWORD must be set");
  }

  const storage = new Storage({ email, password });
  await storage.ready;
  storageInstance = storage;
  return storage;
}

export async function uploadToMega(
  buffer: Buffer,
  filename: string
): Promise<string> {
  const storage = await getMegaStorage();

  return new Promise((resolve, reject) => {
    const upload = storage.upload({ name: filename, size: buffer.length });

    upload.on("error", reject);

    upload.complete.then(async (file) => {
      try {
        const link = await file.link();
        resolve(link);
      } catch (err) {
        reject(err);
      }
    });

    const readable = Readable.from(buffer);
    readable.pipe(upload);
  });
}

export async function downloadFromMega(megaUrl: string): Promise<{ buffer: Buffer; filename: string }> {
  const file = File.fromURL(megaUrl);
  await file.loadAttributes();

  const filename = (file as any).name || "downloaded_file";
  const buffer = await file.downloadBuffer({});

  return { buffer, filename };
}

export function isMegaUrl(text: string): boolean {
  return /https?:\/\/(www\.)?mega\.nz\/(#|file\/|folder\/)/.test(text);
}
