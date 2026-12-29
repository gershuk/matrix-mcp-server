import { MatrixClient } from "matrix-js-sdk";
import https from "https";
import fetch from "node-fetch";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { formatDateFolder } from "./serverTime.js";

/**
 * Maximum size of a media file that can be downloaded through the MCP tool
 */
export const MAX_MEDIA_DOWNLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Parsed reference to a piece of Matrix media
 */
export interface MediaReference {
  serverName: string;
  mediaId: string;
  mxcUrl: string;
  isThumbnail: boolean;
  width?: number;
  height?: number;
  resizeMethod?: string;
}

/**
 * Media content downloaded from the homeserver
 */
export interface DownloadedMedia {
  buffer: Buffer;
  mimeType: string;
  filename?: string;
  serverDate?: Date;
}

const MEDIA_PATH_PATTERN =
  /\/_matrix\/(?:client\/v1|media\/v3|media\/r0)\/media\/(download|thumbnail)\/([^/]+)\/([^/?#]+)/;

function parseMxcUri(mxcUrl: string): { serverName: string; mediaId: string } {
  const rest = mxcUrl.slice("mxc://".length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) {
    throw new Error(`Invalid mxc URI: ${mxcUrl}`);
  }
  const serverName = rest.slice(0, slashIndex);
  const mediaId = rest.slice(slashIndex + 1);
  if (!serverName || !mediaId || mediaId.includes("/")) {
    throw new Error(`Invalid mxc URI: ${mxcUrl}`);
  }
  return { serverName, mediaId };
}

/**
 * Parses a media reference from either an mxc:// URI or a media URL
 * served by the configured homeserver.
 */
export function parseMediaReference(
  input: string,
  homeserverUrl: string
): MediaReference {
  const raw = (input || "").trim();
  if (!raw) {
    throw new Error("mediaUrl is required");
  }

  if (raw.startsWith("mxc://")) {
    const { serverName, mediaId } = parseMxcUri(raw);
    return {
      serverName,
      mediaId,
      mxcUrl: `mxc://${serverName}/${mediaId}`,
      isThumbnail: false,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw);
  } catch {
    throw new Error(`Invalid media URL: ${raw}`);
  }

  let homeserver: URL;
  try {
    homeserver = new URL(homeserverUrl);
  } catch {
    throw new Error(`Invalid homeserver URL: ${homeserverUrl}`);
  }

  if (parsedUrl.host.toLowerCase() !== homeserver.host.toLowerCase()) {
    throw new Error(
      `Media URL host ${parsedUrl.host} does not match the configured homeserver host ${homeserver.host}`
    );
  }

  const match = MEDIA_PATH_PATTERN.exec(parsedUrl.pathname);
  if (!match) {
    throw new Error(
      `Unsupported media URL: ${raw}. Expected a Matrix media URL or an mxc:// URI`
    );
  }

  const [, verb, serverName, mediaId] = match;
  const reference: MediaReference = {
    serverName,
    mediaId,
    mxcUrl: `mxc://${serverName}/${mediaId}`,
    isThumbnail: verb === "thumbnail",
  };

  if (reference.isThumbnail) {
    const width = parsedUrl.searchParams.get("width");
    const height = parsedUrl.searchParams.get("height");
    const method = parsedUrl.searchParams.get("method");
    if (width && Number.isFinite(Number(width))) {
      reference.width = Number(width);
    }
    if (height && Number.isFinite(Number(height))) {
      reference.height = Number(height);
    }
    if (method) {
      reference.resizeMethod = method;
    }
  }

  return reference;
}

/**
 * Builds an HTTP download URL on the homeserver for the given mxc URI.
 * The link does not contain any credentials; authenticated media requires
 * an Authorization: Bearer header (which downloadMedia adds automatically).
 */
export function mxcToHttpUrl(
  client: MatrixClient,
  mxcUrl: string,
  options?: { width?: number; height?: number; resizeMethod?: string }
): string | null {
  const url = client.mxcUrlToHttp(
    mxcUrl,
    options?.width,
    options?.height,
    options?.resizeMethod,
    false,
    undefined,
    true
  );
  return url ? url : null;
}

function parseContentDispositionFilename(
  disposition: string | null
): string | undefined {
  if (!disposition) {
    return undefined;
  }
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      return utf8Match[1];
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(disposition);
  return plainMatch ? plainMatch[1] : undefined;
}

/**
 * Downloads media from the homeserver, attaching the Matrix client access token
 * automatically.
 */
export async function downloadMedia(
  client: MatrixClient,
  reference: MediaReference
): Promise<DownloadedMedia> {
  const downloadUrl = mxcToHttpUrl(
    client,
    reference.mxcUrl,
    reference.isThumbnail
      ? {
          width: reference.width,
          height: reference.height,
          resizeMethod: reference.resizeMethod,
        }
      : undefined
  );

  if (!downloadUrl) {
    throw new Error(`Could not build a download URL for ${reference.mxcUrl}`);
  }

  const accessToken = client.getAccessToken();
  const headers: Record<string, string> = {};
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const response = await fetch(downloadUrl, {
    headers,
    agent: new https.Agent({ rejectUnauthorized: false }),
  });

  if (!response.ok) {
    throw new Error(
      `Media download failed with HTTP ${response.status} ${response.statusText}`
    );
  }

  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > MAX_MEDIA_DOWNLOAD_BYTES) {
    throw new Error(
      `Media is too large to download via MCP (${contentLength} bytes, limit ${MAX_MEDIA_DOWNLOAD_BYTES} bytes). Use the media URL from the message to download it directly.`
    );
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_MEDIA_DOWNLOAD_BYTES) {
    throw new Error(
      `Media is too large to download via MCP (${buffer.byteLength} bytes, limit ${MAX_MEDIA_DOWNLOAD_BYTES} bytes). Use the media URL from the message to download it directly.`
    );
  }

  const contentType = response.headers.get("content-type") || "";
  const mimeType =
    contentType.split(";")[0].trim() || "application/octet-stream";

  const dateHeader = response.headers.get("date");
  const serverDate = dateHeader ? new Date(dateHeader) : undefined;

  return {
    buffer,
    mimeType,
    filename: parseContentDispositionFilename(
      response.headers.get("content-disposition")
    ),
    serverDate:
      serverDate && !Number.isNaN(serverDate.getTime()) ? serverDate : undefined,
  };
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "text/plain": ".txt",
  "application/json": ".json",
};

/**
 * Root directory for downloaded media: MEDIA_DOWNLOAD_DIR or ~/MCP
 */
export function getMediaDownloadRootDir(): string {
  return process.env.MEDIA_DOWNLOAD_DIR || path.join(os.homedir(), "MCP");
}

/**
 * Directory for downloaded media of the given instant: <root>/YYYY-MM-DD
 * (date is taken in UTC / MEDIA_TZ, so the host/container time zone does not matter)
 */
export function getMediaDownloadDir(date: Date = new Date()): string {
  return path.join(getMediaDownloadRootDir(), formatDateFolder(date));
}

function sanitizeFilename(name: string): string {
  const base = path
    .basename(name)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f<>:"|?*]/g, "_")
    .trim();
  return base && base !== "." && base !== ".." ? base : "media";
}

function extensionForMimeType(mimeType: string): string {
  const known = MIME_EXTENSIONS[mimeType.toLowerCase()];
  if (known) {
    return known;
  }
  const subtype = mimeType.split("/")[1];
  if (subtype && /^[a-z0-9+-]+$/i.test(subtype)) {
    return `.${subtype.split("+")[0]}`;
  }
  return "";
}

/**
 * Saves downloaded media to <root>/YYYY-MM-DD/<filename> and returns the
 * absolute path of the saved file. The date folder is derived from the Matrix
 * server time (HTTP Date header of the media response) in UTC / MEDIA_TZ.
 */
export async function saveMediaToDisk(
  media: DownloadedMedia,
  reference: MediaReference,
  filenameOverride?: string
): Promise<string> {
  const directory = getMediaDownloadDir(media.serverDate ?? new Date());
  await fs.mkdir(directory, { recursive: true });

  const preferredName = filenameOverride || media.filename;
  const baseName = preferredName
    ? sanitizeFilename(preferredName)
    : `${sanitizeFilename(reference.mediaId)}${extensionForMimeType(media.mimeType)}`;
  const extension = path.extname(baseName);
  const stem = extension ? baseName.slice(0, -extension.length) : baseName;

  let filePath = path.join(directory, baseName);
  let attempt = 1;
  for (;;) {
    try {
      await fs.access(filePath);
      filePath = path.join(directory, `${stem}-${attempt}${extension}`);
      attempt++;
    } catch {
      break;
    }
  }

  await fs.writeFile(filePath, media.buffer);
  return filePath;
}
