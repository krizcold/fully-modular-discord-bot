export type IpcHandler = (message: any) => unknown;

const handlers: IpcHandler[] = [];

function route(message: unknown): void {
  for (const handler of [...handlers]) handler(message);
}

/** Adds a handler for the web UI's messages; every handler shares the process's one 'message' listener. */
export function onIpcMessage(handler: IpcHandler): void {
  if (!process.listeners('message').includes(route)) {
    // Removing the listener (as tests do with the listeners they added) drops the handlers it carried.
    handlers.length = 0;
    process.on('message', route);
  }
  handlers.push(handler);
}
