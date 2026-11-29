/**
 * MCP Integration Client
 *
 * Manages connections to MCP servers and provides a unified
 * interface for discovering and calling tools.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import logger from "lib/logger";
import { withRetry } from "lib/retry";
import { createGuardedFetch } from "lib/ssrf";

import type {
  MCPContent,
  MCPServerConfig,
  MCPServerInfo,
  MCPServerStatus,
  MCPTool,
  MCPToolResult,
} from "./types";

/**
 * Fetch for a remote MCP transport: every request (the SSE stream, posted
 * messages, OAuth calls) goes through the outbound guard, so the vetted
 * address is pinned, redirects are re-vetted, and a later DNS change cannot
 * retarget an open server at an internal host
 */
const guardedTransportFetch = (config: MCPServerConfig) =>
  createGuardedFetch({ organizationId: config.organizationId });

/**
 * Create the appropriate transport for an MCP server config
 */
export function createTransport(
  config: MCPServerConfig,
): StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport {
  const transportType = config.transport ?? "stdio";

  if (transportType === "sse") {
    if (!config.url) {
      throw new Error(
        `MCP server ${config.id}: url required for SSE transport`,
      );
    }
    return new SSEClientTransport(new URL(config.url), {
      requestInit: config.headers ? { headers: config.headers } : {},
      fetch: guardedTransportFetch(config),
    });
  }

  if (transportType === "http") {
    if (!config.url) {
      throw new Error(
        `MCP server ${config.id}: url required for HTTP transport`,
      );
    }
    return new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: config.headers ? { headers: config.headers } : {},
      fetch: guardedTransportFetch(config),
    });
  }

  if (!config.command) {
    throw new Error(
      `MCP server ${config.id}: command required for stdio transport`,
    );
  }
  return new StdioClientTransport({
    command: config.command,
    args: config.args,
    env: config.env,
    cwd: config.cwd,
  });
}

export class MCPIntegrationClient {
  private clients: Map<string, Client> = new Map();
  private transports: Map<
    string,
    StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport
  > = new Map();
  private serverInfo: Map<string, MCPServerInfo> = new Map();

  /**
   * Connect to an MCP server
   */
  async connect(config: MCPServerConfig): Promise<void> {
    // Disconnect existing connection if any
    if (this.clients.has(config.id)) {
      await this.disconnect(config.id);
    }

    this.updateStatus(config, "connecting");

    try {
      const transport = createTransport(config);

      const client = new Client(
        { name: "vortex-worker", version: "1.0.0" },
        { capabilities: {} },
      );

      await client.connect(transport);

      this.clients.set(config.id, client);
      this.transports.set(config.id, transport);

      // Fetch available tools
      const tools = await this.fetchTools(config.id);

      this.serverInfo.set(config.id, {
        config,
        status: "connected",
        tools,
        connectedAt: new Date(),
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      this.serverInfo.set(config.id, {
        config,
        status: "error",
        tools: [],
        error: errorMessage,
      });
      throw new Error(
        `Failed to connect to MCP server ${config.id}: ${errorMessage}`,
      );
    }
  }

  /**
   * Disconnect from an MCP server
   */
  async disconnect(serverId: string): Promise<void> {
    const client = this.clients.get(serverId);
    const transport = this.transports.get(serverId);

    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors
      }
      this.clients.delete(serverId);
    }

    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore close errors
      }
      this.transports.delete(serverId);
    }

    const info = this.serverInfo.get(serverId);
    if (info) {
      this.serverInfo.set(serverId, {
        ...info,
        status: "disconnected",
        tools: [],
      });
    }
  }

  /**
   * Disconnect from all MCP servers
   */
  async disconnectAll(): Promise<void> {
    const serverIds = Array.from(this.clients.keys());
    await Promise.all(serverIds.map((id) => this.disconnect(id)));
  }

  /**
   * List available tools from an MCP server
   */
  async listTools(serverId: string): Promise<MCPTool[]> {
    const info = this.serverInfo.get(serverId);
    if (info?.tools) {
      return info.tools;
    }
    return this.fetchTools(serverId);
  }

  /**
   * Fetch tools from an MCP server
   */
  private async fetchTools(serverId: string): Promise<MCPTool[]> {
    const client = this.clients.get(serverId);
    if (!client) {
      throw new Error(`MCP server ${serverId} not connected`);
    }

    const result = await client.listTools();

    return result.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as MCPTool["inputSchema"],
    }));
  }

  /**
   * Call a tool on an MCP server
   */
  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<MCPToolResult> {
    const client = this.clients.get(serverId);
    if (!client) {
      return {
        success: false,
        error: `MCP server ${serverId} not connected`,
      };
    }

    try {
      const result = await withRetry(
        () => client.callTool({ name: toolName, arguments: args }),
        {
          maxAttempts: 2,
          onRetry: (error, attempt) => {
            logger.warn("Retrying MCP tool call", {
              serverId,
              toolName,
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        },
      );

      const contentArray = result.content as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;
      const content: MCPContent[] = contentArray.map((c) => {
        if (c.type === "text") {
          return { type: "text" as const, text: c.text ?? "" };
        }
        if (c.type === "image") {
          return {
            type: "image" as const,
            data: c.data ?? "",
            mimeType: c.mimeType ?? "image/png",
          };
        }
        return { type: "resource" as const };
      });

      return {
        success: !result.isError,
        content,
        isError: Boolean(result.isError),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Get information about a connected server
   */
  getServerInfo(serverId: string): MCPServerInfo | undefined {
    return this.serverInfo.get(serverId);
  }

  /**
   * Get all connected servers
   */
  getConnectedServers(): MCPServerInfo[] {
    return Array.from(this.serverInfo.values()).filter(
      (info) => info.status === "connected",
    );
  }

  /**
   * Check if a server is connected
   */
  isConnected(serverId: string): boolean {
    return this.serverInfo.get(serverId)?.status === "connected";
  }

  private updateStatus(config: MCPServerConfig, status: MCPServerStatus): void {
    const existing = this.serverInfo.get(config.id);
    this.serverInfo.set(config.id, {
      config,
      status,
      tools: existing?.tools || [],
      error: undefined,
    });
  }
}

// Singleton instance
let mcpClient: MCPIntegrationClient | null = null;

/**
 * Get the global MCP client instance
 */
export const getMCPClient = (): MCPIntegrationClient => {
  if (!mcpClient) {
    mcpClient = new MCPIntegrationClient();
  }
  return mcpClient;
};

/**
 * Reset the global MCP client (for testing)
 */
export const resetMCPClient = async (): Promise<void> => {
  if (mcpClient) {
    await mcpClient.disconnectAll();
    mcpClient = null;
  }
};
