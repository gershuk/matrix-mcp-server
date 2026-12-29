import { Request, Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import server from "./server.js";

/**
 * Serialize connections to the process-wide McpServer singleton.
 *
 * Two invariants from the MCP SDK must hold:
 *  1. Protocol.connect() throws "Already connected to a transport" if a
 *     transport is still attached, so only one connect may be in flight and the
 *     previous transport must be detached before the next one attaches.
 *  2. In stateless mode (sessionIdGenerator === undefined) the SDK throws
 *     "Stateless transport cannot be reused across requests", so every request
 *     needs its own transport instance.
 *
 * server.close() must never be called here: it tears down the singleton for all
 * subsequent requests, which is what made the endpoint return -32603 forever.
 */
let connectChain: Promise<unknown> = Promise.resolve();

const withServerConnection = <T>(
  work: (transport: StreamableHTTPServerTransport) => Promise<T>
): Promise<T> => {
  const run = connectChain.then(async () => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    try {
      return await work(transport);
    } finally {
      await server.close().catch(() => undefined);
    }
  });

  // Keep the chain alive regardless of outcome so one failed request cannot
  // wedge every later request.
  connectChain = run.catch(() => undefined);

  return run;
};

export const handlePost = async (req: Request, res: Response) => {
  try {
    await withServerConnection((transport) =>
      transport.handleRequest(req, res, req.body)
    );
  } catch (error: any) {
    console.error("Error handling MCP request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: error?.message || "Internal server error",
        },
        id: null,
      });
    }
  }
};

export const handleGet = async (req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed.",
    },
    id: null,
  });
};

export const handleDelete = async (req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed.",
    },
    id: null,
  });
};
