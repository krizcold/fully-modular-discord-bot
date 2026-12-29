// WebSocket Manager - Handles real-time client connections and broadcasts

import { WebSocketServer, WebSocket } from 'ws';
import { IncomingMessage, Server as HTTPServer, ServerResponse } from 'http';
import type { Socket } from 'net';

/** How long the devs' site may go on serving a websocket whose sign-in ended. */
const DEV_CHECK_MS = 5000;

/** Refuses the upgrade on its response, or calls `admit` with the check that says whether the sign-in still holds. */
export type AuthorizeUpgrade = (req: IncomingMessage, res: ServerResponse, admit: (signedIn: () => Promise<boolean>) => void) => void;

/**
 * WebSocket event types for bot status and control
 */
export type WSEvent =
  | 'bot:status'
  | 'bot:log'
  | 'bot:startup'
  | 'bot:shutdown'
  | 'bot:crash'
  | 'bot:metrics:snapshot'
  | 'bot:fleet:status'
  | 'connection:established'
  | 'panel:updated'
  | 'panel:live_status'
  | 'appstore:install:queued'
  | 'appstore:install:started'
  | 'appstore:install:completed'
  | 'appstore:install:failed'
  | 'appstore:install:cancelled'
  | 'appstore:uninstall:queued'
  | 'appstore:uninstall:started'
  | 'appstore:uninstall:completed'
  | 'appstore:uninstall:failed'
  | 'appstore:uninstall:cancelled';

/**
 * Bot status data structure
 */
export interface BotStatusData {
  running: boolean;
  uptime: number;
  processId?: number;
  crashed: boolean;
}

/**
 * Live metrics sample pushed from the bot child every SAMPLE_MS
 */
export interface MetricsSnapshotData {
  t: number;
  cpuPct: number;
  memRssMb: number;
  heapMb: number;
  loopLagMs: number;
  diskTotalMb: number;
  metricsEnabled: boolean;
}

/**
 * Bot log event data
 */
export interface BotLogData {
  line: string;
  timestamp: string;
}

/**
 * Bot crash event data
 */
export interface BotCrashData {
  code: number | null;
  signal: string | null;
  logs: string[];
}

/**
 * Bot shutdown event data
 */
export interface BotShutdownData {
  signal: string;
  emergency: boolean;
}

/**
 * Connection authenticated event data
 */
export interface ConnectionAuthData {
  message: string;
}

/**
 * Panel updated event data (for real-time panel updates)
 */
export interface PanelUpdatedData {
  panelId: string;
  guildId: string | null;
  sessionId: string | null;
  panel: any; // Serialized panel response
  timestamp: string;
}

/**
 * App Store install/uninstall job event data
 */
export interface AppStoreInstallJobData {
  id: string;
  kind: 'install' | 'uninstall';
  moduleName: string;
  repoId?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  enqueuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  loaded?: boolean;
  unloaded?: boolean;
  skipped?: boolean;
  message?: string;
}

/**
 * Union type for all WebSocket event data
 */
export type WSEventData =
  | BotStatusData
  | BotLogData
  | BotCrashData
  | BotShutdownData
  | ConnectionAuthData
  | PanelUpdatedData
  | AppStoreInstallJobData;

/**
 * WebSocket message structure sent to clients
 */
export interface WSMessage {
  type: WSEvent;
  data: WSEventData;
  timestamp: string;
  sequence: number;
}

/**
 * WebSocket Manager - Manages WebSocket connections and broadcasts
 *
 * Features:
 * - At most 100 clients at once
 * - Heartbeat mechanism to detect stale connections
 * - Automatic cleanup of dead clients
 * - Sequence numbers for gap detection
 * - Graceful shutdown support
 */
export class WebSocketManager {
  private wss: WebSocketServer;
  private clients: Set<WebSocket> = new Set();
  private clientHeartbeats: Map<WebSocket, NodeJS.Timeout> = new Map();
  private sequenceNumber: number = 0;
  private devClients: Map<WebSocket, () => Promise<boolean>> = new Map();
  private devCheck: NodeJS.Timeout | null = null;

  private readonly MAX_CLIENTS = 100;
  private readonly HEARTBEAT_INTERVAL_MS = 30000; // 30 seconds

  /**
   * Creates a new WebSocket manager
   * @param server - the socket listener's HTTP server; the network listener has no /ws, the dev port's is serveDevs
   */
  constructor(server: HTTPServer) {
    this.wss = new WebSocketServer({
      server,
      path: '/ws'
    });
    // ws re-emits the HTTP server's listen errors here; startWebUI logs them.
    this.wss.on('error', () => undefined);

    this.setupServer();
  }

  /**
   * Set up WebSocket server event handlers
   */
  private setupServer(): void {
    this.wss.on('connection', (ws: WebSocket) => this.addClient(ws));

    console.log('[WebSocket] Server initialized on /ws');
  }

  private addClient(ws: WebSocket): boolean {
    console.log('[WebSocket] New connection');

    // Check max clients limit
    if (this.clients.size >= this.MAX_CLIENTS) {
      console.warn('[WebSocket] Max clients reached, rejecting connection');
      ws.close(1008, 'Server full');
      return false;
    }

    this.clients.add(ws);
    console.log(`[WebSocket] Client connected. Total clients: ${this.clients.size}`);

    this.sendToClient(ws, 'connection:established', {
      message: 'Connected to bot manager WebSocket'
    });

    // Set up heartbeat mechanism
    this.setupHeartbeat(ws);

    // Handle client disconnect
    ws.on('close', () => {
      console.log('[WebSocket] Client disconnected');
      this.cleanupClient(ws);
    });

    // Handle errors
    ws.on('error', (error) => {
      console.error('[WebSocket] Client error:', error);
      this.cleanupClient(ws);
    });

    // Handle pong responses (for heartbeat)
    ws.on('pong', () => {
      // Client is alive, reset will be handled in heartbeat check
    });
    return true;
  }

  /** The dev port's /ws: each upgrade passes `authorize` first, and a client whose sign-in ended is closed. */
  public serveDevs(server: HTTPServer, authorize: AuthorizeUpgrade): void {
    const wss = new WebSocketServer({ noServer: true, path: '/ws' });
    server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      // Node takes its own error handler off an upgraded socket; one left without any would end the process.
      const onError = () => { socket.destroy(); };
      socket.on('error', onError);
      const res = new ServerResponse(req);
      res.shouldKeepAlive = false;
      res.once('finish', () => socket.end());
      try {
        res.assignSocket(socket);
        authorize(req, res, signedIn => {
          if (!server.listening || socket.destroyed) return void socket.destroy();
          res.detachSocket(socket);
          socket.off('error', onError);
          wss.handleUpgrade(req, socket, head, ws => {
            if (this.addClient(ws)) this.watchDev(ws, signedIn);
          });
        });
      } catch (error) {
        console.error('[WebSocket] An upgrade on the dev port failed:', error);
        socket.destroy();
      }
    });
  }

  private watchDev(ws: WebSocket, signedIn: () => Promise<boolean>): void {
    this.devClients.set(ws, signedIn);
    this.devCheck ??= setInterval(() => { void this.closeEndedDevs(); }, DEV_CHECK_MS).unref();
  }

  private async closeEndedDevs(): Promise<void> {
    for (const [ws, signedIn] of [...this.devClients]) {
      if (await signedIn().catch(() => false)) continue;
      this.cleanupClient(ws);
      ws.close(1008, 'Sign-in ended');
    }
  }

  /** Ends every websocket of the dev port at once. */
  public endDevs(): void {
    for (const ws of [...this.devClients.keys()]) {
      this.cleanupClient(ws);
      ws.terminate();
    }
  }


  /**
   * Set up heartbeat mechanism for a client
   * @param ws - The WebSocket client
   */
  private setupHeartbeat(ws: WebSocket): void {
    let isAlive = true;

    // Set pong handler to mark client as alive
    ws.on('pong', () => {
      isAlive = true;
    });

    // Set up periodic ping
    const heartbeatInterval = setInterval(() => {
      if (!isAlive) {
        console.log('[WebSocket] Client failed heartbeat, terminating');
        this.cleanupClient(ws);
        ws.terminate();
        return;
      }

      isAlive = false;
      try {
        ws.ping();
      } catch (error) {
        console.error('[WebSocket] Error sending ping:', error);
        this.cleanupClient(ws);
      }
    }, this.HEARTBEAT_INTERVAL_MS);

    // Store interval for cleanup
    this.clientHeartbeats.set(ws, heartbeatInterval);
  }

  /**
   * Clean up client resources
   * @param ws - The WebSocket client to clean up
   */
  private cleanupClient(ws: WebSocket): void {
    // Remove from clients set
    const counted = this.clients.delete(ws);
    this.devClients.delete(ws);
    if (this.devClients.size === 0 && this.devCheck) {
      clearInterval(this.devCheck);
      this.devCheck = null;
    }

    // Clear heartbeat interval
    const heartbeatInterval = this.clientHeartbeats.get(ws);
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      this.clientHeartbeats.delete(ws);
    }

    // A client the bot closes itself comes here again on its close event.
    if (counted) console.log(`[WebSocket] Client cleaned up. Total clients: ${this.clients.size}`);
  }

  /**
   * Send message to a specific client
   * @param ws - WebSocket client to send to
   * @param type - Event type
   * @param data - Event data payload
   */
  private sendToClient(ws: WebSocket, type: WSEvent, data: WSEventData): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        const message: WSMessage = {
          type,
          data,
          timestamp: new Date().toISOString(),
          sequence: ++this.sequenceNumber
        };
        ws.send(JSON.stringify(message));
      } catch (error) {
        console.error('[WebSocket] Error sending to client:', error);
        this.cleanupClient(ws);
      }
    }
  }

  /**
   * Broadcast event to all connected clients
   * @param type - Event type to broadcast
   * @param data - Event data payload
   *
   * Features:
   * - Serializes message once for efficiency
   * - Adds sequence number for gap detection
   * - Automatically cleans up dead clients
   * - Reduces log noise for high-frequency events
   */
  /** The number of clients the message went to. */
  public broadcast(type: WSEvent, data: WSEventData): number {
    const message: WSMessage = {
      type,
      data,
      timestamp: new Date().toISOString(),
      sequence: ++this.sequenceNumber
    };

    const messageStr = JSON.stringify(message);
    let sentCount = 0;
    const deadClients: WebSocket[] = [];

    this.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(messageStr);
          sentCount++;
        } catch (error) {
          console.error('[WebSocket] Failed to send to client:', error);
          deadClients.push(client);
        }
      } else {
        // Mark non-open clients for removal
        deadClients.push(client);
      }
    });

    // Clean up dead clients
    deadClients.forEach(client => {
      this.cleanupClient(client);
      try {
        client.terminate();
      } catch (error) {
        // Ignore termination errors
      }
    });

    // Only log non-log events to reduce noise (metrics/fleet snapshots tick every 5s)
    if (type !== 'bot:log' && type !== 'bot:metrics:snapshot' && type !== 'bot:fleet:status') {
      console.log(`[WebSocket] Broadcasted ${type} to ${sentCount} clients (seq: ${message.sequence})`);
    }
    return sentCount;
  }

  /**
   * Get the number of currently connected clients
   * @returns Number of active WebSocket connections
   */
  public getClientCount(): number {
    return this.clients.size;
  }

  /**
   * Close all connections and shut down WebSocket server
   *
   * Performs graceful shutdown:
   * 1. Cleans up all client heartbeat intervals
   * 2. Sends close message to all clients
   * 3. Terminates WebSocket server
   *
   * This method should be called during application shutdown.
   */
  public close(): void {
    console.log('[WebSocket] Closing all connections...');

    // Clean up all clients and their heartbeat intervals
    this.clients.forEach((client) => {
      this.cleanupClient(client);
      try {
        client.close(1000, 'Server shutting down');
      } catch (error) {
        console.error('[WebSocket] Error closing client:', error);
      }
    });

    // Close the WebSocket server
    this.wss.close();
    console.log('[WebSocket] Server closed');
  }
}
