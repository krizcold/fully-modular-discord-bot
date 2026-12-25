// How a discord.js client that answers interactions connects to Discord's REST API. Discord drops an interaction not
// answered within 3 seconds, so an answer reuses an open connection and never waits on one slow connect alone.

import { DefaultRestOptions, RESTJSONErrorCodes, type RESTOptions } from 'discord.js';
import { Agent, buildConnector, Response } from 'undici';

/** Cloudflare, in front of discord.com, closes a connection idle for 400 s; the bot closes its own 10 s before. */
export const IDLE_CONNECTION_MS = 390_000;
/** A connection still not open by then gets a second try beside it, and the first of the two to open is used. */
export const SECOND_CONNECT_MS = 1_000;
/** undici's own limit, kept for both tries together. */
const CONNECT_LIMIT_MS = 10_000;

const neverOpened = new WeakSet<object>();

/** Whether a request failed with this error because no connection opened for it, so nothing of it was sent. */
export const connectionNeverOpened = (error: unknown): boolean => neverOpened.has(error as object);

function connector(): buildConnector.connector {
  const first = buildConnector({ timeout: CONNECT_LIMIT_MS });
  const second = buildConnector({ timeout: CONNECT_LIMIT_MS - SECOND_CONNECT_MS });
  return (options, callback) => {
    let running = 1;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const settle: buildConnector.Callback = (error, socket) => {
      running -= 1;
      if (done) {
        socket?.destroy();
        return;
      }
      if (error && running > 0) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        neverOpened.add(error);
        callback(error, null);
      } else {
        callback(null, socket);
      }
    };
    first(options, settle);
    timer = setTimeout(() => {
      running += 1;
      second(options, settle);
    }, SECOND_CONNECT_MS);
  };
}

/** The REST agent of a discord.js client that answers interactions. */
export function discordAgent(): Agent {
  return new Agent({ keepAliveTimeout: IDLE_CONNECTION_MS, connect: connector() });
}

const FIRST_ANSWER = /\/interactions\/([^/]+)\/[^/]+\/callback(?:\?|$)/;
/** First answers with a try whose end is unknown, by their headers object: @discordjs/rest passes the same one on each retry. */
const mayHaveArrived = new WeakSet<object>();

type Send = RESTOptions['makeRequest'];
type Answer = Awaited<ReturnType<Send>>;

/** What Discord answers to a first answer it takes, as far as it is known without that answer. */
function taken(url: string, interactionId: string): Answer {
  if (new URL(url).searchParams.get('with_response') !== 'true') return new Response(null, { status: 204 });
  return Response.json({ interaction: { id: interactionId }, resource: null });
}

/** A client error to a first answer that an earlier try may have delivered: 40060 says that it did. */
async function settled(answer: Answer, url: string, interactionId: string): Promise<Answer> {
  const text = await answer.text();
  let code: unknown;
  try { code = JSON.parse(text)?.code; } catch { /* not Discord's JSON */ }
  if (code === RESTJSONErrorCodes.InteractionHasAlreadyBeenAcknowledged) return taken(url, interactionId);
  return new Response(text, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
}

/**
 * Sends a request, and once more when its connection failed and a second copy can do no harm: nothing of it was sent, or
 * it is an interaction's first answer, of which Discord takes one.
 */
async function sendRequest(url: string, init: Parameters<Send>[1], resent: boolean): Promise<Answer> {
  const interactionId = FIRST_ANSWER.exec(url)?.[1];
  const request = init.headers as object;
  let answer: Answer;
  try {
    answer = await DefaultRestOptions.makeRequest(url, init);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const unsent = connectionNeverOpened(error);
    if (interactionId && !unsent) mayHaveArrived.add(request);
    const safe = unsent ? code !== 'UND_ERR_CONNECT_TIMEOUT' : interactionId !== undefined;
    // @discordjs/rest sends again by itself after an ECONNRESET.
    if (resent || !safe || code === 'ECONNRESET') throw error;
    return sendRequest(url, init, true);
  }
  if (!interactionId) return answer;
  if (answer.status >= 500) mayHaveArrived.add(request);
  const refused = answer.status >= 400 && answer.status < 500;
  return refused && mayHaveArrived.has(request) ? settled(answer, url, interactionId) : answer;
}

/** The REST options of a discord.js client that answers interactions. */
export function discordRest(): Pick<RESTOptions, 'agent' | 'makeRequest'> {
  return { agent: discordAgent(), makeRequest: (url, init) => sendRequest(url, init, false) };
}
