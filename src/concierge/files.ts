// Files the owner attached in the website chat (personal-planner's ops_attachments). The website sends each one's
// metadata, and the bytes (base64) of images only, so the model can see them. Nothing here is logged.
import type { ImageMime, ModelImage } from "../common/model.ts";

export const FILE_ID = /^[a-f0-9]{32}$/;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_FILES = 10;
export const MAX_IMAGES = 4;
export const MAX_IMAGE_TOTAL = 20 * 1024 * 1024;

/** A file's metadata, as the concierge keeps it per conversation. */
export interface FileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
}
export interface IncomingFile extends FileRef {
  /** Base64 bytes, images only. */
  data?: string;
}

const SIGNATURES: Record<ImageMime, (b: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b) => ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")),
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};
const isImageMime = (m: string): m is ImageMime => Object.hasOwn(SIGNATURES, m);

/** The request's `attachments` (undefined -> []), or an error message. Each image's data must be strict base64 of
 *  bytes that match its type, its size and the caps. */
export function parseAttachments(v: unknown): { ok: true; files: IncomingFile[] } | { ok: false; error: string } {
  if (v === undefined) return { ok: true, files: [] };
  if (!Array.isArray(v) || v.length > MAX_FILES) return { ok: false, error: `attachments must be a list of at most ${MAX_FILES} files` };
  const files: IncomingFile[] = [];
  let images = 0;
  let total = 0;
  for (const raw of v) {
    const { id, name, mime, size, data } = (raw ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !FILE_ID.test(id)) return { ok: false, error: "attachment id must be 32 lowercase hex characters" };
    if (typeof name !== "string" || !name.trim() || name.length > 200) return { ok: false, error: "attachment name must be 1 to 200 characters" };
    if (typeof mime !== "string" || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) || mime.length > 100) return { ok: false, error: "attachment mime must be a media type" };
    if (!Number.isInteger(size) || (size as number) < 0 || (size as number) > MAX_FILE_BYTES) return { ok: false, error: "attachment size must be at most 5 MB" };
    const f: IncomingFile = { id, name, mime, size: size as number };
    if (data !== undefined) {
      if (!isImageMime(mime)) return { ok: false, error: "only images (png, jpeg, gif, webp) may carry data" };
      // Strict base64 by round trip (Node's decoder skips bad characters; a grouped regex overflows on megabytes).
      const bytes = typeof data === "string" ? Buffer.from(data, "base64") : null;
      if (!bytes || bytes.toString("base64") !== data) return { ok: false, error: "attachment data must be base64" };
      if (bytes.length !== size) return { ok: false, error: "attachment data does not match its size" };
      if (!SIGNATURES[mime](bytes)) return { ok: false, error: `attachment data is not a ${mime} file` };
      images++;
      total += bytes.length;
      if (images > MAX_IMAGES || total > MAX_IMAGE_TOTAL) return { ok: false, error: `at most ${MAX_IMAGES} images and 20 MB per message` };
      f.data = data;
    }
    files.push(f);
  }
  return { ok: true, files };
}

/** The images of a message, for the model. */
export const imagesOf = (files: IncomingFile[]): ModelImage[] =>
  files.flatMap((f) => (f.data !== undefined && isImageMime(f.mime) ? [{ mime: f.mime, data: f.data }] : []));
