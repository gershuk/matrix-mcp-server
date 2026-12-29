import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EventType, MatrixClient } from "matrix-js-sdk";
import { createConfiguredMatrixClient, getAccessToken, getMatrixContext } from "../../utils/server-helpers.js";
import { removeClientFromCache } from "../../matrix/client.js";
import {
  processMessage,
  processMessagesByDate,
  countMessagesByUser,
  ProcessedMessage,
} from "../../matrix/messageProcessor.js";
import { downloadMedia, mxcToHttpUrl, parseMediaReference, saveMediaToDisk } from "../../matrix/media.js";
import { saveMessagesToDisk } from "../../matrix/messageFile.js";
import { parseDateBoundary } from "../../matrix/serverTime.js";
import { ToolRegistrationFunction } from "../../types/tool-types.js";

// Initial sync window: only this many messages come from the sync request,
// everything above is filled in by the pagination loop.
const INITIAL_SYNC_LIMIT = 500;

// Tool: Get room messages
export const getRoomMessagesHandler = async (
  { roomId, limit }: { roomId: string; limit: number },
  { requestInfo, authInfo }: any
) => {
  const { matrixUserId, homeserverUrl } = getMatrixContext(requestInfo?.headers);
  const accessToken = getAccessToken(requestInfo?.headers, authInfo?.token);
  const effectiveLimit = Math.max(1, Math.floor(limit || 20));

  try {
    const client = await createConfiguredMatrixClient(homeserverUrl, matrixUserId, accessToken);

    const room = client.getRoom(roomId);
    if (!room) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Room with ID ${roomId} not found. You may not be a member of this room.`,
          },
        ],
        isError: true,
      };
    }

    const timeline = room.getLiveTimeline();
    let events = timeline.getEvents();

    const isRoomMessage = (event: any) =>
      event.getType() === EventType.RoomMessage;

    // Paginate backwards until we have enough messages or history is exhausted.
    // Works even when the initial-sync window is smaller than the requested limit.
    let attempts = 0;
    const maxAttempts = 200;
    let stalls = 0;
    while (events.filter(isRoomMessage).length < effectiveLimit && attempts < maxAttempts) {
      const before = events.length;
      const hasMore = await client.paginateEventTimeline(timeline, {
        backwards: true,
        limit: Math.max(effectiveLimit, 50),
      });
      events = timeline.getEvents();
      attempts++;
      if (!hasMore) {
        break;
      }
      // The SDK keeps hasMore=true on empty chunks, so stop when the timeline stops growing.
      if (events.length === before) {
        stalls++;
        if (stalls >= 2) {
          break;
        }
      } else {
        stalls = 0;
      }
    }

    const messages = await Promise.all(
      events
        .filter(isRoomMessage)
        .map((event) => processMessage(event, client))
    );

    const validMessages = messages
      .filter((message): message is ProcessedMessage => message !== null)
      .slice(-effectiveLimit);

    if (validMessages.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No messages found in room ${room.name || roomId}`,
          },
        ],
      };
    }

    const saved = await saveMessagesToDisk(validMessages, roomId);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(saved),
        },
      ],
    };
  } catch (error: any) {
    console.error(`Failed to get room messages: ${error.message}`);
    removeClientFromCache(matrixUserId, homeserverUrl);
    return {
      content: [
        {
          type: "text",
          text: `Error: Failed to get room messages - ${error.message}`,
        },
      ],
      isError: true,
    };
  }
};

// Tool: Get messages by date
export const getMessagesByDateHandler = async (
  {
    roomId,
    startDate,
    endDate,
    limit,
  }: { roomId: string; startDate: string; endDate: string; limit?: number },
  { requestInfo, authInfo }: any
) => {
  const { matrixUserId, homeserverUrl } = getMatrixContext(requestInfo?.headers);
  const accessToken = getAccessToken(requestInfo?.headers, authInfo?.token);
  const effectiveLimit = Math.max(1, Math.floor(limit || 1000));

  try {
    const client = await createConfiguredMatrixClient(homeserverUrl, matrixUserId, accessToken);
    const room = client.getRoom(roomId);
    if (!room) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Room with ID ${roomId} not found. You may not be a member of this room.`,
          },
        ],
        isError: true,
      };
    }

    const timeline = room.getLiveTimeline();
    let events = timeline.getEvents();

    // Paginate backwards until the timeline reaches the start of the requested
    // range (or the room history is exhausted), so the date filter sees the
    // whole range even when the initial sync window is smaller.
    const startBoundary = parseDateBoundary(startDate);
    let attempts = 0;
    const maxAttempts = 200;
    let stalls = 0;
    while (attempts < maxAttempts) {
      const oldestEventTs = events.length > 0 ? events[0].getTs() : undefined;
      if (oldestEventTs !== undefined && oldestEventTs <= startBoundary) {
        break;
      }
      const before = events.length;
      const hasMore = await client.paginateEventTimeline(timeline, {
        backwards: true,
        limit: Math.max(effectiveLimit, 100),
      });
      events = timeline.getEvents();
      attempts++;
      if (!hasMore) {
        break;
      }
      // The SDK keeps hasMore=true on empty chunks, so stop when the timeline stops growing.
      if (events.length === before) {
        stalls++;
        if (stalls >= 2) {
          break;
        }
      } else {
        stalls = 0;
      }
    }

    const messages = (
      await processMessagesByDate(events, startDate, endDate, client)
    ).slice(-effectiveLimit);

    if (messages.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No messages found in room ${
              room.name || roomId
            } between ${startDate} and ${endDate}`,
          },
        ],
      };
    }

    const saved = await saveMessagesToDisk(
      messages,
      `${roomId}_${startDate}_${endDate}`
    );
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(saved),
        },
      ],
    };
  } catch (error: any) {
    console.error(`Failed to filter messages by date: ${error.message}`);
    removeClientFromCache(matrixUserId, homeserverUrl);
    return {
      content: [
        {
          type: "text",
          text: `Error: Failed to filter messages by date - ${error.message}`,
        },
      ],
      isError: true,
    };
  }
};

// Tool: Identify active users
export const identifyActiveUsersHandler = async (
  { roomId, limit }: { roomId: string; limit: number },
  { requestInfo, authInfo }: any
) => {
  const { matrixUserId, homeserverUrl } = getMatrixContext(requestInfo?.headers);
  const accessToken = getAccessToken(requestInfo?.headers, authInfo?.token);
  
  try {
    const client = await createConfiguredMatrixClient(homeserverUrl, matrixUserId, accessToken);
    const room = client.getRoom(roomId);
    if (!room) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Room with ID ${roomId} not found. You may not be a member of this room.`,
          },
        ],
        isError: true,
      };
    }

    const events = room.getLiveTimeline().getEvents();
    const activeUsers = countMessagesByUser(events, limit);

    return {
      content:
        activeUsers.length > 0
          ? activeUsers.map((user) => ({
              type: "text",
              text: `${user.userId}: ${user.count} messages`,
            }))
          : [
              {
                type: "text",
                text: `No message activity found in room ${room.name || roomId}`,
              },
            ],
    };
  } catch (error: any) {
    console.error(`Failed to identify active users: ${error.message}`);
    removeClientFromCache(matrixUserId, homeserverUrl);
    return {
      content: [
        {
          type: "text",
          text: `Error: Failed to identify active users - ${error.message}`,
        },
      ],
      isError: true,
    };
  }
};

// Tool: Download media
export const downloadMediaHandler = async (
  { mediaUrl, filename }: { mediaUrl: string; filename?: string },
  { requestInfo, authInfo }: any
) => {
  const { matrixUserId, homeserverUrl } = getMatrixContext(requestInfo?.headers);
  const accessToken = getAccessToken(requestInfo?.headers, authInfo?.token);
  let client: MatrixClient | undefined;

  try {
    const reference = parseMediaReference(mediaUrl, homeserverUrl);
    client = await createConfiguredMatrixClient(homeserverUrl, matrixUserId, accessToken);
    const downloaded = await downloadMedia(client, reference);

    let savedPath: string | undefined;
    let saveError: string | undefined;
    try {
      savedPath = await saveMediaToDisk(downloaded, reference, filename);
    } catch (error: any) {
      saveError = error?.message || String(error);
      console.error(`Failed to save media to disk: ${saveError}`);
    }

    const metadata = {
      mxcUrl: reference.mxcUrl,
      url: mxcToHttpUrl(client, reference.mxcUrl) || undefined,
      mimeType: downloaded.mimeType,
      size: downloaded.buffer.byteLength,
      filename: savedPath ? savedPath.split("/").pop() : downloaded.filename,
      path: savedPath,
      saveError,
    };

    const data = downloaded.buffer.toString("base64");
    const content: CallToolResult["content"] = [
      {
        type: "text",
        text: JSON.stringify(metadata),
      },
    ];

    if (downloaded.mimeType.startsWith("image/")) {
      content.push({
        type: "image",
        data,
        mimeType: downloaded.mimeType,
      });
    } else if (downloaded.mimeType.startsWith("audio/")) {
      content.push({
        type: "audio",
        data,
        mimeType: downloaded.mimeType,
      });
    } else {
      content.push({
        type: "resource",
        resource: {
          uri: reference.mxcUrl,
          mimeType: downloaded.mimeType,
          blob: data,
        },
      });
    }

    return { content };
  } catch (error: any) {
    console.error(`Failed to download media: ${error.message}`);
    if (client) {
      removeClientFromCache(matrixUserId, homeserverUrl);
    }
    return {
      content: [
        {
          type: "text",
          text: `Error: Failed to download media - ${error.message}`,
        },
      ],
      isError: true,
    };
  }
};

// Registration function
export const registerMessageTools: ToolRegistrationFunction = (server) => {
  // Tool: Get room messages
  server.registerTool(
    "get-room-messages",
    {
      title: "Get Matrix Room Messages",
      description:
        "Retrieve recent messages from a specific Matrix room. Messages are saved as a JSON file (eventId, timestamp, sender, type, text, replyTo for replies, media[] with homeserver download links) into the media download folder; the tool returns the file path to read them from",
      inputSchema: {
        roomId: z.string().describe("Matrix room ID (e.g., !roomid:domain.com)"),
        limit: z
          .number()
          .optional()
          .default(20)
          .describe(
            `Number of most recent messages to retrieve. Initial sync loads the last ${INITIAL_SYNC_LIMIT} messages; anything above that is paginated backwards until exactly this many messages are returned (default: 20)`
          ),
      },
    },
    getRoomMessagesHandler
  );

  // Tool: Get messages by date
  server.registerTool(
    "get-messages-by-date",
    {
      title: "Get Matrix Messages by Date Range",
      description:
        "Retrieve messages from a Matrix room within a specific date range. Messages are saved as a JSON file (eventId, timestamp, sender, type, text, replyTo for replies, media[] with homeserver download links) into the media download folder; the tool returns the file path to read them from",
      inputSchema: {
        roomId: z.string().describe("Matrix room ID (e.g., !roomid:domain.com)"),
        startDate: z
          .string()
          .describe("Start date in ISO 8601 format (e.g., 2024-01-01T00:00:00Z)"),
        endDate: z
          .string()
          .describe("End date in ISO 8601 format (e.g., 2024-01-02T00:00:00Z)"),
        limit: z
          .number()
          .optional()
          .default(1000)
          .describe(
            "Maximum number of messages to return from the range; the most recent ones are kept (default: 1000)"
          ),
      },
    },
    getMessagesByDateHandler
  );

  // Tool: Identify active users
  server.registerTool(
    "identify-active-users",
    {
      title: "Identify Most Active Users",
      description: "Find the most active users in a Matrix room based on message count in recent history",
      inputSchema: {
        roomId: z.string().describe("Matrix room ID (e.g., !roomid:domain.com)"),
        limit: z
          .number()
          .default(10)
          .describe("Maximum number of active users to return (default: 10)"),
      },
    },
    identifyActiveUsersHandler
  );

  // Tool: Download media
  server.registerTool(
    "download-media",
    {
      title: "Download Matrix Media",
      description:
        "Download a media attachment (image, video, audio or file) from the Matrix homeserver using the url or mxcUrl from a message media[] entry. The access token is added automatically, the file is saved to <MEDIA_DOWNLOAD_DIR>/<YYYY-MM-DD>/ (default ~/MCP/<YYYY-MM-DD>/) and its absolute path is returned in the metadata; images and audio are also returned as native content blocks, other files as a base64 resource",
      inputSchema: {
        mediaUrl: z
          .string()
          .describe(
            "Media URL (media[].url) or mxc:// URI (media[].mxcUrl) from a message"
          ),
        filename: z
          .string()
          .optional()
          .describe(
            "Optional filename to save the media as (e.g. media[].filename from a message)"
          ),
      },
    },
    downloadMediaHandler
  );
};