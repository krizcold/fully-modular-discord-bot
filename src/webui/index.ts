// src/webui/index.ts

import { createServer as createHTTPServer, request as httpRequest, Server } from 'http';
import { request as httpsRequest } from 'https';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { BotManager } from './botManager';
import { endGuildRequests } from './utils/guildRequests';
import { createNetworkApp, createSocketApp } from './server';
import { socketPath, SOCKET_PATH_MAX_BYTES } from './socketPath';
import { WebSocketManager } from './websocketManager';
import { getInstallQueue } from './utils/installQueue';
import { setNotificationIPCDispatcher } from '../bot/internalSetup/utils/premiumNotifications';
import { ensureDurableSessionSecret } from '../utils/envLoader';
import { drainForExit, exitProcess, setGuildWriteGate } from '../bot/internalSetup/utils/dataManager';
import { MigrationService } from '../bot/internalSetup/utils/dataMigration';
import { stopSessionStore } from './auth/sessionManager';

/**
 * Drain the parent process's write queue before exit (bounded). The web-UI
 * parent imports the same dataManager facade (config.ts writes route through it),
 * so accepted config writes live in this process's pendingOps until flushed; an
 * exit without this loses them. Mirrors the bot child's clientInitializer drain.
 */
export async function flushBeforeExit(): Promise<void> {
  await drainForExit(5000);
}

/**
 * Tell the bot manager this bot's web UI is now serving, so the manager keeps
 * the Open button disabled until the UI is actually reachable after a (re)start.
 * Fire-and-forget with a couple of retries; a standalone bot (no manager env)
 * skips it, and a lost ping just leaves Open gated until the next start (safe).
 */
function reportWebUiReady(attempt = 1): void {
  const base = (process.env.BOT_MANAGER_INTERNAL_URL || '').trim();
  const botId = (process.env.BOT_ID || '').trim();
  const token = (process.env.BOT_MANAGER_UPDATE_TOKEN || '').trim();
  if (!base || !botId || !token) return; // standalone (no manager) - nothing to report
  let url: URL;
  try {
    url = new URL(`${base.replace(/\/$/, '')}/api/bots/${botId}/webui-ready`);
  } catch {
    return;
  }
  const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
  let settled = false;
  const retry = () => {
    if (settled) return;
    settled = true;
    if (attempt < 3) setTimeout(() => reportWebUiReady(attempt + 1), 3000);
  };
  const req = doRequest(
    url,
    { method: 'POST', headers: { 'X-Bot-Token': token, 'Content-Length': 0 }, timeout: 5000 },
    res => {
      res.resume();
      if ((res.statusCode || 0) >= 500) retry();
      else settled = true;
    },
  );
  req.on('error', () => retry());
  req.on('timeout', () => req.destroy());
  req.end();
}

const SOCKET_NEXT_STEP = "smdb and the manager's Bot settings cannot reach this bot; set SMDB_SOCKET or stop the other copy";

const NETWORK_SERVES = "the member page, payment webhooks and the manager's hooks";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function listenOn(server: Server, target: string | { port: number; host: string }): Promise<NodeJS.ErrnoException | null> {
  return new Promise(resolve => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      resolve(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(null);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      if (typeof target === 'string') server.listen(target);
      else server.listen(target.port, target.host);
    } catch (error) {
      server.off('error', onError);
      server.off('listening', onListening);
      resolve(error as NodeJS.ErrnoException);
    }
  });
}

/** 'answers' when something accepts a connection at the path, else the error code. */
function probeSocket(file: string): Promise<string> {
  return new Promise(resolve => {
    const probe = net.connect(file);
    const done = (outcome: string) => {
      clearTimeout(timer);
      probe.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => done('no answer within 2 s'), 2000);
    probe.once('connect', () => done('answers'));
    probe.once('error', (error: NodeJS.ErrnoException) => done(error.code || error.message));
  });
}

/**
 * Opens the owner API's socket at `file`. A socket file nobody answers is a leftover of a crash or a restart and is
 * removed; one that answers belongs to another copy of the bot and is left alone. Every refusal is logged.
 */
export async function openSocket(server: Server, file: string): Promise<boolean> {
  const refuse = (cause: string): false => {
    console.error(`[WebUI] The smdb socket at ${file} was not opened: ${cause}. ${SOCKET_NEXT_STEP}.`);
    return false;
  };
  const pipe = process.platform === 'win32';
  if (!pipe) {
    const bytes = Buffer.byteLength(file);
    if (bytes > SOCKET_PATH_MAX_BYTES) return refuse(`the path is ${bytes} bytes long and Linux takes at most ${SOCKET_PATH_MAX_BYTES}`);
    const dir = path.dirname(file);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Only the bot's own folder is tightened: a folder SMDB_SOCKET names may be shared, such as /tmp.
      if (file === socketPath({})) fs.chmodSync(dir, 0o700);
    } catch (error) {
      return refuse(`its folder ${dir} could not be made (${errorText(error)})`);
    }
  }
  let failure = await listenOn(server, file);
  if (failure?.code === 'EADDRINUSE') {
    const probe = await probeSocket(file);
    if (probe === 'answers') return refuse('another copy of the bot answers there');
    if (pipe || probe !== 'ECONNREFUSED') return refuse(`something holds the path and it could not be checked (${probe})`);
    try {
      if (!fs.lstatSync(file).isSocket()) return refuse('a file that is not a socket is at the path');
      fs.unlinkSync(file);
    } catch (error) {
      return refuse(`the leftover socket could not be removed (${errorText(error)})`);
    }
    console.warn(`[WebUI] Removed a leftover smdb socket at ${file} that nothing answered`);
    failure = await listenOn(server, file);
  }
  if (failure) return refuse(failure.message);
  if (!pipe) {
    try {
      fs.chmodSync(file, 0o600);
    } catch (error) {
      server.close();
      return refuse(`its mode could not be set to 0600 (${errorText(error)})`);
    }
  }
  return true;
}

async function openNetwork(server: Server, port: number, host: string): Promise<boolean> {
  const failure = await listenOn(server, { port, host });
  if (!failure) return true;
  console.error(`[WebUI] The network port ${host}:${port} was not opened (${failure.message}): ${NETWORK_SERVES} do not answer. Free the port, then run /webui start in Discord or restart the bot.`);
  return false;
}

export interface WebUiListeners {
  /** The member page, payment webhooks and the manager's hooks, on WEBUI_PORT. */
  network: Server;
  /** The owner API and /ws, at socketPath(). */
  socket: Server;
}

export async function startWebUI(botManager: BotManager): Promise<WebUiListeners> {
  console.log('[WebUI] Starting web interface...');

  // TODO (dev mode): generate src/webui/public/build-info.js with
  // { version, buildId: "dev", buildDate: now } so the header badge shows
  // something other than "Development" when running outside Docker.

  // Durable SESSION_SECRET before the session middleware is built, so
  // sessions survive restarts.
  ensureDurableSessionSecret();

  // This process's own guild writes wait out a data migration (the bot process installs no gate).
  setGuildWriteGate(() => (botManager.migrationRunning() ? 'A data migration is running' : null));

  // One migration service serves the manager's hook and the migrate route, so a POST of either sees the running job.
  const migration = new MigrationService(botManager);
  const networkServer = createHTTPServer(await createNetworkApp(botManager, migration));
  const socketServer = createHTTPServer(createSocketApp(botManager, migration));
  const PORT = parseInt(process.env.WEBUI_PORT || '8080', 10);
  const HOST = '0.0.0.0';

  const wsManager = new WebSocketManager(socketServer);
  botManager.setWebSocketManager(wsManager);

  // Driven from Discord via the access-log buttons or the /webui command. Both act on the network listener only:
  // smdb keeps working through the socket, and the bot child stays connected, so Discord is the recovery path.
  botManager.setWebUiControl({
    stop: () => {
      if (!networkServer.listening) return;
      networkServer.close(() => console.warn(`[WebUI] Network listener stopped by control action: ${NETWORK_SERVES} stop answering; smdb keeps working`));
    },
    start: () => {
      if (networkServer.listening) return;
      void openNetwork(networkServer, PORT, HOST).then(open => {
        if (open) console.warn('[WebUI] Network listener restarted by control action');
      });
    },
  });

  // Wire install/uninstall queue events → WebSocket broadcasts
  const installQueue = getInstallQueue();
  installQueue.setBotManager(botManager);

  // PremiumManager (running in this process too) needs a way to deliver
  // notifications via the bot. Register a thin IPC bridge; PremiumManager
  // will call `dispatchPremiumNotification(...)` and not care about routing.
  setNotificationIPCDispatcher((holder, kind, payload) =>
    botManager.dispatchNotification(holder, kind, payload)
  );
  const queueEventMap: Record<string, 'queued' | 'started' | 'completed' | 'failed' | 'cancelled'> = {
    enqueued: 'queued',
    started: 'started',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'cancelled'
  };
  for (const [internalEvent, suffix] of Object.entries(queueEventMap)) {
    installQueue.on(internalEvent, (job: any) => {
      const channel = `appstore:${job.kind}:${suffix}` as const;
      wsManager.broadcast(channel as any, job);
    });
  }

  const closeServer = (server: Server) => new Promise<void>(resolve => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });

  // Set up graceful shutdown handlers
  const shutdown = async (signal: string) => {
    console.log(`[WebUI] Received ${signal}, shutting down gracefully...`);

    // Close WebSocket connections
    wsManager.close();

    botManager.beginExit();
    // Shutdown bot; when the child is already gone this calls off a pending
    // automatic start.
    await botManager.shutdown(false);
    await botManager.endLocalChain();
    await endGuildRequests();

    stopSessionStore();

    // Drain accepted config writes before exit (bounded), so none are lost.
    await flushBeforeExit();

    void Promise.all([closeServer(networkServer), closeServer(socketServer)]).then(() => {
      console.log('[WebUI] Server closed');
      exitProcess(0);
    });

    // Force exit if graceful shutdown takes too long
    setTimeout(() => {
      console.error('[WebUI] Forced shutdown after timeout');
      exitProcess(1);
    }, 10000); // 10 second timeout
  };

  // Register shutdown handlers
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // The socket first, so smdb reaches the bot even when the network port cannot open.
  const file = socketPath();
  if (await openSocket(socketServer, file)) console.log(`[WebUI] smdb socket open at ${file}: the owner API and /ws`);
  if (await openNetwork(networkServer, PORT, HOST)) {
    console.log(`[WebUI] Network listener on ${HOST}:${PORT}: ${NETWORK_SERVES}`);
    reportWebUiReady();
  }
  return { network: networkServer, socket: socketServer };
}
