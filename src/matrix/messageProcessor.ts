import * as sdk from "matrix-js-sdk";
import { MatrixClient, EventType } from "matrix-js-sdk";
import { mxcToHttpUrl } from "./media.js";
import { parseDateBoundary } from "./serverTime.js";

/**
 * Thumbnail of a media attachment
 */
export interface MediaThumbnail {
  mxcUrl?: string;
  url: string;
  mimeType?: string;
  size?: number;
  width?: number;
  height?: number;
  encrypted?: boolean;
}

/**
 * Media attachment of a message with a download link on the homeserver
 */
export interface MediaAttachment {
  type: string;
  mxcUrl?: string;
  url: string;
  filename?: string;
  mimeType?: string;
  size?: number;
  width?: number;
  height?: number;
  encrypted?: boolean;
  thumbnail?: MediaThumbnail;
}

/**
 * Reference to the event a message replies to
 */
export interface ReplyReference {
  eventId: string;
  sender?: string;
  timestamp?: string;
  type?: string;
  text?: string;
}

/**
 * Represents a processed message that can be returned to MCP clients
 */
export interface ProcessedMessage {
  eventId: string;
  timestamp: string;
  sender: string;
  type: string;
  text: string;
  replyTo?: ReplyReference;
  media: MediaAttachment[];
}

function isMxc(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("mxc://");
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

function getMxcFromSource(source: any): string | undefined {
  if (isMxc(source?.url)) {
    return source.url;
  }
  if (isMxc(source?.file?.url)) {
    return source.file.url;
  }
  return undefined;
}

/**
 * Builds a media attachment entry (including thumbnail info) for the given content
 */
function buildMediaEntry(
  client: MatrixClient,
  type: string,
  source: any
): MediaAttachment | null {
  if (!source || typeof source !== "object") {
    return null;
  }

  const info = (source.info && typeof source.info === "object"
    ? source.info
    : {}) as any;
  const mxcUrl = getMxcFromSource(source);
  const encrypted = Boolean(source.file?.url);

  const thumbnailMxc = isMxc(info.thumbnail_url)
    ? info.thumbnail_url
    : isMxc(info.thumbnail_file?.url)
      ? info.thumbnail_file.url
      : undefined;

  let thumbnail: MediaThumbnail | undefined;
  if (thumbnailMxc && thumbnailMxc !== mxcUrl) {
    const thumbnailInfo = (
      info.thumbnail_info && typeof info.thumbnail_info === "object"
        ? info.thumbnail_info
        : {}
    ) as any;
    const width =
      typeof thumbnailInfo.w === "number" ? thumbnailInfo.w : undefined;
    const height =
      typeof thumbnailInfo.h === "number" ? thumbnailInfo.h : undefined;
    const thumbnailUrl = mxcToHttpUrl(
      client,
      thumbnailMxc,
      width || height ? { width, height, resizeMethod: "scale" } : undefined
    );
    if (thumbnailUrl) {
      thumbnail = {
        mxcUrl: thumbnailMxc,
        url: thumbnailUrl,
        mimeType:
          typeof thumbnailInfo.mimetype === "string"
            ? thumbnailInfo.mimetype
            : undefined,
        size:
          typeof thumbnailInfo.size === "number"
            ? thumbnailInfo.size
            : undefined,
        width,
        height,
        encrypted: Boolean(info.thumbnail_file?.url),
      };
    }
  }

  const filename =
    typeof source.filename === "string"
      ? source.filename
      : typeof source.body === "string"
        ? source.body
        : undefined;

  let url: string | undefined;
  if (mxcUrl) {
    url = mxcToHttpUrl(client, mxcUrl) || undefined;
  } else if (isHttpUrl(source.url)) {
    url = source.url;
  }

  if (!url && thumbnail) {
    return {
      type,
      mxcUrl: thumbnail.mxcUrl,
      url: thumbnail.url,
      filename,
      mimeType: thumbnail.mimeType,
      size: thumbnail.size,
      width: thumbnail.width,
      height: thumbnail.height,
      encrypted: thumbnail.encrypted,
    };
  }

  if (!url) {
    return null;
  }

  const entry: MediaAttachment = {
    type,
    mxcUrl,
    url,
    filename,
    mimeType: typeof info.mimetype === "string" ? info.mimetype : undefined,
    size: typeof info.size === "number" ? info.size : undefined,
    width: typeof info.w === "number" ? info.w : undefined,
    height: typeof info.h === "number" ? info.h : undefined,
    encrypted,
  };

  if (thumbnail) {
    entry.thumbnail = thumbnail;
  }

  return entry;
}

/**
 * Inline emoticon (<img data-mx-emoticon ...>) found in a rich formatted_body
 */
export interface Emoticon {
  mxcUrl: string;
  alt?: string;
  title?: string;
  width?: number;
  height?: number;
}

function getAttribute(tag: string, name: string): string | undefined {
  const doubleQuoted = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag);
  if (doubleQuoted) {
    return doubleQuoted[1];
  }
  const singleQuoted = new RegExp(`${name}\\s*=\\s*'([^']*)'`, "i").exec(tag);
  return singleQuoted ? singleQuoted[1] : undefined;
}

/**
 * Extracts inline emoticons from the rich formatted_body of a message
 */
export function extractEmoticons(content: any): Emoticon[] {
  const emoticons: Emoticon[] = [];
  const formatted =
    typeof content?.formatted_body === "string" ? content.formatted_body : "";
  if (!formatted) {
    return emoticons;
  }

  const imgTags = /<img\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgTags.exec(formatted)) !== null) {
    const tag = match[0];
    if (!/data-mx-emoticon/i.test(tag)) {
      continue;
    }
    const src = getAttribute(tag, "src");
    if (!isMxc(src)) {
      continue;
    }
    const emoticon: Emoticon = { mxcUrl: src };
    const alt = getAttribute(tag, "alt");
    const title = getAttribute(tag, "title");
    if (alt) {
      emoticon.alt = alt;
    }
    if (title) {
      emoticon.title = title;
    }
    const width = getAttribute(tag, "width");
    const height = getAttribute(tag, "height");
    if (width && Number.isFinite(Number(width))) {
      emoticon.width = Number(width);
    }
    if (height && Number.isFinite(Number(height))) {
      emoticon.height = Number(height);
    }
    emoticons.push(emoticon);
  }

  return emoticons;
}

/**
 * Extracts all media attachments (including several attachments per message)
 * with download links on the homeserver
 */
export function extractMedia(
  client: MatrixClient,
  content: any
): MediaAttachment[] {
  const media: MediaAttachment[] = [];
  if (!content || typeof content !== "object") {
    return media;
  }

  const msgtype = typeof content.msgtype === "string" ? content.msgtype : "m.file";

  const addEntry = (entry: MediaAttachment | null) => {
    if (!entry) {
      return;
    }
    const key = entry.mxcUrl || entry.url;
    if (!media.some((existing) => (existing.mxcUrl || existing.url) === key)) {
      media.push(entry);
    }
  };

  addEntry(buildMediaEntry(client, msgtype, content));

  if (Array.isArray(content.attachments)) {
    for (const attachment of content.attachments) {
      if (!attachment || typeof attachment !== "object") {
        continue;
      }
      const attachmentType =
        typeof attachment.msgtype === "string" ? attachment.msgtype : "m.file";
      addEntry(buildMediaEntry(client, attachmentType, attachment));
    }
  }

  for (const emoticon of extractEmoticons(content)) {
    const url = mxcToHttpUrl(client, emoticon.mxcUrl);
    if (!url) {
      continue;
    }
    addEntry({
      type: "m.image",
      mxcUrl: emoticon.mxcUrl,
      url,
      filename: (emoticon.alt || emoticon.title || "").replace(/^:+|:+$/g, "") || undefined,
      width: emoticon.width,
      height: emoticon.height,
    });
  }

  return media;
}

/**
 * Returns the event ID this message replies to, if any
 */
export function getReplyEventId(content: any): string | undefined {
  if (!content || typeof content !== "object") {
    return undefined;
  }
  const relatesTo = content["m.relates_to"];
  const inReplyTo = relatesTo?.["m.in_reply_to"] ?? content["m.in_reply_to"];
  const eventId = inReplyTo?.event_id;
  return typeof eventId === "string" && eventId.length > 0 ? eventId : undefined;
}

/**
 * Removes the quoted fallback ("<mx-reply>" / "> <@user> ...") prefix that
 * Matrix clients add to the body of a rich reply
 */
function stripReplyFallback(body: string, content: any): string {
  if (!body) {
    return body;
  }
  const lines = body.split("\n");
  if (!lines[0] || !lines[0].startsWith(">")) {
    return body;
  }
  const formatted =
    typeof content?.formatted_body === "string" ? content.formatted_body : "";
  if (!formatted.includes("<mx-reply>") && !lines[0].startsWith("> <")) {
    return body;
  }
  let index = 0;
  while (index < lines.length && lines[index].startsWith(">")) {
    index++;
  }
  if (index < lines.length && lines[index].trim() === "") {
    index++;
  }
  const remainder = lines.slice(index).join("\n");
  return remainder.length > 0 ? remainder : body;
}

function getEventText(content: any): string {
  if (!content || typeof content !== "object") {
    return "";
  }
  const body = typeof content.body === "string" ? content.body : "";
  if (!body) {
    // Emoticon-only messages carry an empty body, keep their names as text
    return extractEmoticons(content)
      .map((emoticon) => emoticon.alt || emoticon.title)
      .filter((name): name is string => Boolean(name))
      .join(" ");
  }
  return getReplyEventId(content) ? stripReplyFallback(body, content) : body;
}

async function resolveReply(
  event: sdk.MatrixEvent,
  replyEventId: string,
  matrixClient: MatrixClient
): Promise<ReplyReference> {
  const reference: ReplyReference = { eventId: replyEventId };
  const roomId = event.getRoomId();
  if (!roomId) {
    return reference;
  }

  const targetEvent = matrixClient.getRoom(roomId)?.findEventById(replyEventId);
  if (targetEvent) {
    const targetContent = targetEvent.getContent();
    reference.sender = targetEvent.getSender() || undefined;
    reference.timestamp = new Date(targetEvent.getTs()).toISOString();
    reference.type =
      targetEvent.getType() === EventType.RoomMessage
        ? String(targetContent?.msgtype || "m.text")
        : targetEvent.getType();
    reference.text = getEventText(targetContent) || undefined;
    return reference;
  }

  try {
    const rawEvent: any = await matrixClient.fetchRoomEvent(roomId, replyEventId);
    if (rawEvent) {
      const targetContent = rawEvent.content || {};
      reference.sender =
        typeof rawEvent.sender === "string" ? rawEvent.sender : undefined;
      reference.timestamp =
        typeof rawEvent.origin_server_ts === "number"
          ? new Date(rawEvent.origin_server_ts).toISOString()
          : undefined;
      reference.type =
        rawEvent.type === EventType.RoomMessage
          ? String(targetContent.msgtype || "m.text")
          : typeof rawEvent.type === "string"
            ? rawEvent.type
            : undefined;
      reference.text = getEventText(targetContent) || undefined;
    }
  } catch (error: any) {
    console.warn(
      `Failed to fetch reply target ${replyEventId}: ${error?.message || error}`
    );
  }

  return reference;
}

/**
 * Processes a Matrix event and extracts relevant content
 *
 * @param event - Matrix event to process
 * @param matrixClient - Matrix client instance for fetching additional data
 * @returns Promise<ProcessedMessage | null> - Processed message or null if not processable
 */
export async function processMessage(
  event: sdk.MatrixEvent,
  matrixClient: MatrixClient | null
): Promise<ProcessedMessage | null> {
  if (!matrixClient) {
    throw new Error("Matrix client is not initialized.");
  }

  const content = event.getContent();

  if (event.getType() !== EventType.RoomMessage || !content) {
    return null;
  }

  const msgtype = typeof content.msgtype === "string" ? content.msgtype : "m.text";
  const media = extractMedia(matrixClient, content);
  const replyEventId = getReplyEventId(content);
  const text = getEventText(content);

  if (!text && media.length === 0) {
    return null;
  }

  const message: ProcessedMessage = {
    eventId: event.getId() || "",
    timestamp: new Date(event.getTs()).toISOString(),
    sender: event.getSender() || "unknown",
    type: msgtype,
    text,
    media,
  };

  if (replyEventId) {
    message.replyTo = await resolveReply(event, replyEventId, matrixClient);
  }

  return message;
}

/**
 * Filters and processes messages within a date range
 *
 * Date boundaries are parsed against the Matrix server time base (UTC):
 * explicit offsets are converted as-is, naive values are interpreted in
 * MEDIA_TZ when set, otherwise in UTC
 *
 * @param events - Array of Matrix events
 * @param startDate - Start date string
 * @param endDate - End date string
 * @param matrixClient - Matrix client instance
 * @returns Promise<ProcessedMessage[]> - Array of processed messages
 */
export async function processMessagesByDate(
  events: sdk.MatrixEvent[],
  startDate: string,
  endDate: string,
  matrixClient: MatrixClient
): Promise<ProcessedMessage[]> {
  const start = parseDateBoundary(startDate);
  const end = parseDateBoundary(endDate);

  const filteredEvents = events.filter((event) => {
    if (event.getType() !== EventType.RoomMessage) {
      return false;
    }
    const timestamp = event.getTs();
    return timestamp >= start && timestamp <= end;
  });

  const messages = await Promise.all(
    filteredEvents.map((event) => processMessage(event, matrixClient))
  );

  return messages.filter((message) => message !== null) as ProcessedMessage[];
}

/**
 * Counts messages by user in a room
 *
 * @param events - Array of Matrix events
 * @param limit - Maximum number of users to return
 * @returns Array of user message counts
 */
export function countMessagesByUser(
  events: sdk.MatrixEvent[],
  limit: number = 10
): Array<{ userId: string; count: number }> {
  const userMessageCounts: Record<string, number> = {};

  events
    .filter((event) => event.getType() === EventType.RoomMessage)
    .forEach((event) => {
      const sender = event.getSender();
      if (sender) {
        userMessageCounts[sender] = (userMessageCounts[sender] || 0) + 1;
      }
    });

  return Object.entries(userMessageCounts)
    .sort(([, countA], [, countB]) => countB - countA)
    .slice(0, limit)
    .map(([userId, count]) => ({ userId, count }));
}
