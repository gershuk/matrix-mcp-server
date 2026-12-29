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
import { ToolRegistrationFunction } from "../../types/tool-types.js";

const messagesToContent = (messages: ProcessedMessage[]) =>
  messages.map((message) => ({
    type: "text" as const,
    text: JSON.stringify(message),
  }));

// Tool: Get room messages
export const getRoomMessagesHandler = async (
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

    const timeline = room.getLiveTimeline();
    let events = timeline.getEvents();

    const isRoomMessage = (event: any) =>
      event.getType() === EventType.RoomMessage;

    // Paginate backwards until we have enough messages or history is exhausted
    let attempts = 0;
    while (events.filter(isRoomMessage).length < limit && attempts < 20) {
      const hasMore = await client.paginateEventTimeline(timeline, {
        backwards: true,
        limit: Math.max(limit, 50),
      });
      events = timeline.getEvents();
      attempts++;
      if (!hasMore) {
        break;
      }
    }

    const messages = await Promise.all(
      events
        .filter(isRoomMessage)
        .slice(-limit)
        .map((event) => processMessage(event, client))
    );

    const validMessages = messages.filter(
      (message): message is ProcessedMessage => message !== null
    );

    return {
      content:
        validMessages.length > 0
          ? messagesToContent(validMessages)
          : [
              {
                type: "text",
                text: `No messages found in room ${room.name || roomId}`,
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
  { roomId, startDate, endDate }: { roomId: string; startDate: string; endDate: string },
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
    const messages = await processMessagesByDate(events, startDate, endDate, client);

    return {
      content:
        messages.length > 0
          ? messagesToContent(messages)
          : [
              {
                type: "text",
                text: `No messages found in room ${
                  room.name || roomId
                } between ${startDate} and ${endDate}`,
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
        "Retrieve recent messages from a specific Matrix room as JSON (eventId, timestamp, sender, type, text, replyTo for replies, media[] with homeserver download links)",
      inputSchema: {
        roomId: z.string().describe("Matrix room ID (e.g., !roomid:domain.com)"),
        limit: z
          .number()
          .default(20)
          .describe("Maximum number of messages to retrieve (default: 20)"),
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
        "Retrieve messages from a Matrix room within a specific date range as JSON (eventId, timestamp, sender, type, text, replyTo for replies, media[] with homeserver download links)",
      inputSchema: {
        roomId: z.string().describe("Matrix room ID (e.g., !roomid:domain.com)"),
        startDate: z
          .string()
          .describe("Start date in ISO 8601 format (e.g., 2024-01-01T00:00:00Z)"),
        endDate: z
          .string()
          .describe("End date in ISO 8601 format (e.g., 2024-01-02T00:00:00Z)"),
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