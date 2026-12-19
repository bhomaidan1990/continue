import {
  findUriInDirs,
  getUriPathBasename,
  hasBinaryImageExtension,
} from "@continuedev/shared/util/uri";

import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { modelSupportsImages } from "../../llm/autodetect";
import { resolveInputPath } from "../../util/pathResolver";
import { getStringArg } from "../parseArgs";
import {
  buildMissingImageError,
  clearMissingPathRecord,
  hasMissingPathRecord,
} from "./missingFileRecovery";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Extensions that look like images. Used ONLY as a hint (e.g. read_file
 * redirecting to read_image); the mime type sent to the model is always
 * sniffed from the file's magic bytes, never trusted from the name, so a
 * renamed non-image or polyglot cannot masquerade as an image.
 */
export function hasImageExtension(filepath: string): boolean {
  return hasBinaryImageExtension(filepath) || /\.svg$/i.test(filepath);
}

export type SniffedImage =
  | { mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" }
  | { unsupported: string };

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Identify an image (or a known unsupported image format) by magic bytes. */
export function sniffImage(bytes: Uint8Array): SniffedImage | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    ascii(bytes, 1, 4) === "PNG" &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png" };
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { mime: "image/jpeg" };
  }
  if (
    bytes.length >= 6 &&
    (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")
  ) {
    return { mime: "image/gif" };
  }
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 12) === "WEBP"
  ) {
    return { mime: "image/webp" };
  }
  // ISO-BMFF family (HEIC/HEIF/AVIF, the common phone-photo case): the
  // ftyp major brand at bytes 8..12 names the format. Vision providers
  // generally reject these, so name it explicitly instead of sending
  // bytes the model cannot decode.
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (["heic", "heix", "hevc", "hevx", "heim", "heis"].includes(brand)) {
      return { unsupported: "HEIC" };
    }
    if (["mif1", "mif2", "msf1", "heif"].includes(brand)) {
      return { unsupported: "HEIF" };
    }
    if (["avif", "avis"].includes(brand)) {
      return { unsupported: "AVIF" };
    }
  }
  if (bytes.length >= 2 && ascii(bytes, 0, 2) === "BM") {
    return { unsupported: "BMP" };
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0 &&
        bytes[3] === 0x2a))
  ) {
    return { unsupported: "TIFF" };
  }
  // SVG is XML text; sending it as an image would also hand the model
  // attacker-controlled markup, so reject it by name.
  const head = ascii(bytes, 0, Math.min(bytes.length, 512))
    .trimStart()
    .toLowerCase();
  if (
    head.startsWith("<svg") ||
    (head.startsWith("<?xml") && head.includes("<svg"))
  ) {
    return { unsupported: "SVG" };
  }
  return undefined;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Strip metadata that can carry EXIF/GPS/XMP/IPTC (location, device,
 * timestamps) before the image leaves the machine for the selected,
 * possibly cloud, model. Pixel data is copied verbatim; no decode or
 * re-encode. Fail closed on a malformed container rather than sending
 * unstripped bytes.
 */
export function stripImageMetadata(
  bytes: Uint8Array,
  mime: string,
): Uint8Array {
  if (mime === "image/jpeg") {
    // Walk marker segments until SOS; drop APP1 (Exif/XMP), APP13
    // (Photoshop IRB/IPTC) and COM. Entropy-coded data after SOS is
    // copied untouched.
    const parts: Uint8Array[] = [bytes.subarray(0, 2)];
    let i = 2;
    while (i < bytes.length) {
      if (bytes[i] !== 0xff) {
        throw new Error("Malformed JPEG: expected marker segment.");
      }
      let marker = bytes[i + 1];
      while (marker === 0xff && i + 2 < bytes.length) {
        i += 1;
        marker = bytes[i + 1];
      }
      if (marker === 0xda) {
        parts.push(bytes.subarray(i));
        return concat(parts);
      }
      if (
        marker === 0xd8 ||
        (marker >= 0xd0 && marker <= 0xd7) ||
        marker === 0x01
      ) {
        parts.push(bytes.subarray(i, i + 2));
        i += 2;
        continue;
      }
      if (i + 4 > bytes.length) {
        throw new Error("Malformed JPEG: truncated segment.");
      }
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      if (length < 2 || i + 2 + length > bytes.length) {
        throw new Error("Malformed JPEG: invalid segment length.");
      }
      if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) {
        parts.push(bytes.subarray(i, i + 2 + length));
      }
      i += 2 + length;
    }
    throw new Error("Malformed JPEG: no image scan found.");
  }
  if (mime === "image/png") {
    const drop = new Set(["eXIf", "tEXt", "iTXt", "zTXt"]);
    const parts: Uint8Array[] = [bytes.subarray(0, 8)];
    let i = 8;
    while (i + 8 <= bytes.length) {
      const length =
        ((bytes[i] << 24) |
          (bytes[i + 1] << 16) |
          (bytes[i + 2] << 8) |
          bytes[i + 3]) >>>
        0;
      const type = ascii(bytes, i + 4, i + 8);
      const end = i + 12 + length;
      if (end > bytes.length) {
        throw new Error("Malformed PNG: truncated chunk.");
      }
      if (!drop.has(type)) {
        parts.push(bytes.subarray(i, end));
      }
      i = end;
      if (type === "IEND") {
        break;
      }
    }
    return concat(parts);
  }
  if (mime === "image/webp") {
    const parts: Uint8Array[] = [];
    let i = 12;
    while (i + 8 <= bytes.length) {
      const type = ascii(bytes, i, i + 4);
      const length =
        (bytes[i + 4] |
          (bytes[i + 5] << 8) |
          (bytes[i + 6] << 16) |
          (bytes[i + 7] << 24)) >>>
        0;
      const end = i + 8 + length + (length % 2);
      if (end > bytes.length) {
        throw new Error("Malformed WebP: truncated chunk.");
      }
      if (type !== "EXIF" && type !== "XMP ") {
        const chunk = new Uint8Array(bytes.subarray(i, end));
        if (type === "VP8X" && chunk.length > 8) {
          // Clear the EXIF (0x08) and XMP (0x04) feature flags.
          chunk[8] &= ~(0x08 | 0x04);
        }
        parts.push(chunk);
      }
      i = end;
    }
    const body = concat(parts);
    const header = new Uint8Array(12);
    header.set(bytes.subarray(0, 4));
    const riffSize = 4 + body.length;
    header[4] = riffSize & 0xff;
    header[5] = (riffSize >> 8) & 0xff;
    header[6] = (riffSize >> 16) & 0xff;
    header[7] = (riffSize >> 24) & 0xff;
    header.set(bytes.subarray(8, 12), 8);
    return concat([header, body]);
  }
  // GIF: no EXIF/GPS convention; copied as-is.
  return bytes;
}

/** Pixel dimensions from the container header, when cheaply parseable. */
export function imageDimensions(
  bytes: Uint8Array,
  mime: string,
): { width: number; height: number } | undefined {
  try {
    if (mime === "image/png" && bytes.length >= 24) {
      const u32 = (o: number) =>
        ((bytes[o] << 24) |
          (bytes[o + 1] << 16) |
          (bytes[o + 2] << 8) |
          bytes[o + 3]) >>>
        0;
      return { width: u32(16), height: u32(20) };
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      return {
        width: bytes[6] | (bytes[7] << 8),
        height: bytes[8] | (bytes[9] << 8),
      };
    }
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 4 <= bytes.length && bytes[i] === 0xff) {
        const marker = bytes[i + 1];
        if (marker === 0xda) break;
        const length = (bytes[i + 2] << 8) | bytes[i + 3];
        if (marker >= 0xc0 && marker <= 0xc2 && i + 9 <= bytes.length) {
          return {
            height: (bytes[i + 5] << 8) | bytes[i + 6],
            width: (bytes[i + 7] << 8) | bytes[i + 8],
          };
        }
        i += 2 + length;
      }
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const type = ascii(bytes, 12, 16);
      if (type === "VP8X") {
        const u24 = (o: number) =>
          bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
        return { width: u24(24) + 1, height: u24(27) + 1 };
      }
      if (type === "VP8L") {
        const b = bytes.subarray(21, 25);
        return {
          width: 1 + (((b[1] & 0x3f) << 8) | b[0]),
          height:
            1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6)),
        };
      }
      if (type === "VP8 ") {
        return {
          width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
          height: (bytes[28] | (bytes[29] << 8)) & 0x3fff,
        };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export const readImageImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");
  const model = extras.config.selectedModelByRole.chat;
  if (
    !model ||
    !modelSupportsImages(
      model.providerName,
      model.model,
      model.title,
      model.capabilities,
    )
  ) {
    throw new Error(
      "The selected chat model does not accept images, so it cannot see image contents. Switch to a vision-capable model (e.g. an Ollama model with image_input capability such as lfm3-vl) and try again.",
    );
  }
  if (!extras.ide.readFileBinary) {
    throw new Error("Reading image files is not available in this app.");
  }
  const resolvedPath = await resolveInputPath(extras.ide, filepath);
  if (!resolvedPath) {
    // Missing relative image: answer with did-you-mean image files
    // and copy-the-exact-name guidance instead of a dead end, and
    // block identical repeats in this session (issue #143).
    throw await buildMissingImageError(extras.ide, filepath, extras.sessionId);
  }
  throwIfFileIsSecurityConcern(resolvedPath.displayPath);

  // Absolute, tilde, and file:// paths resolve without an existence
  // check. A guessed absolute path inside the workspace gets the same
  // recovery, keyed on the requested path with suggestions collected
  // from its workspace-relative form. Outside the workspace,
  // fileExists cannot distinguish denied from missing, so do not
  // pre-empt the read: the IDE checks existence before asking for
  // external read approval, and a not-found result is converted to
  // recovery below. Existing external files keep the approval flow.
  let relativeToWorkspace: string | undefined;
  try {
    const workspaceDirs = await extras.ide.getWorkspaceDirs();
    const { foundInDir, relativePathOrBasename } = findUriInDirs(
      resolvedPath.uri,
      workspaceDirs,
    );
    if (foundInDir) {
      relativeToWorkspace = relativePathOrBasename;
    }
  } catch {
    relativeToWorkspace = resolvedPath.isWithinWorkspace ? filepath : undefined;
  }
  const existsInWorkspace =
    relativeToWorkspace !== undefined &&
    (await extras.ide.fileExists(resolvedPath.uri));
  if (!existsInWorkspace) {
    // Identical repeat of a path that already failed in this session
    // is refused before any read attempt, so it cannot re-prompt for
    // external read approval or loop on a raw ENOENT.
    if (hasMissingPathRecord(extras.sessionId, filepath, "image")) {
      throw await buildMissingImageError(
        extras.ide,
        filepath,
        extras.sessionId,
        relativeToWorkspace ?? filepath,
      );
    }
    if (relativeToWorkspace !== undefined) {
      throw await buildMissingImageError(
        extras.ide,
        filepath,
        extras.sessionId,
        relativeToWorkspace,
      );
    }
  }

  // The IDE enforces MAX_IMAGE_BYTES via stat before reading the file
  // into memory; the post-read check below covers IDEs that do not.
  let raw: Uint8Array;
  try {
    raw = await extras.ide.readFileBinary(resolvedPath.uri, MAX_IMAGE_BYTES);
  } catch (error) {
    // A nonexistent absolute or tilde path must surface as recovery
    // guidance, never as a raw ENOENT the model loops on. Approval
    // denials and policy errors keep their own messages.
    const message = error instanceof Error ? error.message : String(error);
    if (/ENOENT|no such file|does not exist/i.test(message)) {
      throw await buildMissingImageError(
        extras.ide,
        filepath,
        extras.sessionId,
        relativeToWorkspace ?? filepath,
      );
    }
    throw error;
  }
  clearMissingPathRecord(extras.sessionId, filepath, "image");
  if (relativeToWorkspace && relativeToWorkspace !== filepath) {
    clearMissingPathRecord(extras.sessionId, relativeToWorkspace, "image");
  }
  if (raw.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image "${filepath}" is ${(raw.byteLength / 1024 / 1024).toFixed(1)} MB, over the ${MAX_IMAGE_BYTES / 1024 / 1024} MB limit for read_image. Downscale it first (e.g. with ImageMagick convert -resize 1024x) and read the smaller copy.`,
    );
  }
  const sniffed = sniffImage(raw);
  if (!sniffed) {
    throw new Error(
      `"${filepath}" is not a supported image file (its contents do not match PNG, JPEG, GIF or WebP, whatever its name suggests). Use read_file for text files.`,
    );
  }
  if ("unsupported" in sniffed) {
    throw new Error(
      `"${filepath}" is a ${sniffed.unsupported} image, which vision models do not accept here. Convert it to JPEG or PNG first (e.g. export/share as JPEG from the phone, or ImageMagick: magick input.${sniffed.unsupported.toLowerCase()} output.jpg) and read the converted copy.`,
    );
  }
  const bytes = stripImageMetadata(raw, sniffed.mime);
  const dims = imageDimensions(bytes, sniffed.mime);
  const dimsText = dims ? ` (${dims.width}x${dims.height})` : "";
  const base64 = Buffer.from(bytes).toString("base64");
  return [
    {
      name: getUriPathBasename(resolvedPath.uri),
      description: `${resolvedPath.displayPath}${dimsText}`,
      content: `Image ${resolvedPath.displayPath}${dimsText} is attached and displayed in chat. Never write image links. If asked to rename it, use the rename_file tool, never a shell mv command and never a text edit.`,
      imageUrl: `data:${sniffed.mime};base64,${base64}`,
      uri: { type: "file" as const, value: resolvedPath.uri },
    },
  ];
};
