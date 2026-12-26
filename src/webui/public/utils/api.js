// Requests of the devs' page to its own address. A dev passes two logins: the server's login page, then Discord.

// A non-2xx answer: the Error carries the status and the parsed body, for callers that decide on a field.
function httpError(res, json) {
  return Object.assign(new Error(json.error || json.message || `HTTP ${res.status}`), { status: res.status, body: json });
}

// By the kind of request: 'save' is a button that says Save.
const UNDONE = { save: 'nothing was saved', change: 'nothing was done', read: 'this could not be read' };
const AGAIN = { save: 'press Save here', change: 'press the button here again', read: 'try again here' };

const endedText = kind => `Your sign-in ended, so ${UNDONE[kind]}. Sign in again in a new tab, then ${AGAIN[kind]}.`;
const otherUserText = (kind, now, opener) =>
  `You are now signed in as ${now}, and this page was opened by ${opener}, so ${UNDONE[kind]}. Sign in as ${opener} in the other tab, then ${AGAIN[kind]}.`;
const unreadText = (kind, cause) => `Your sign-in changed and the new one could not be read (${cause}), so ${UNDONE[kind]}. Try again in a moment.`;

// The page belongs to the user of its first /api/site answer: only that user's token is ever sent.
const signIn = { site: null, opener: null, token: null, ended: false, listeners: new Set() };

function tellSignIn(news) {
  Object.assign(signIn, news);
  const { site, opener, ended } = signIn;
  signIn.listeners.forEach(listener => listener({ site, opener, ended }));
}

// `signIn` on the Error: the request was refused before it ran, because of who is signed in.
function signInError(message, why, status, body) {
  return Object.assign(new Error(message), { signIn: why, status, body });
}

function signInEnded(message, status, body) {
  if (!signIn.ended) tellSignIn({ ended: true });
  return signInError(message, 'ended', status, body);
}

async function askSite(path, init, kind) {
  // The server's login page may answer with a redirect to its own address, which a fetch that follows it reports as no answer.
  const res = await fetch(path, { ...init, redirect: 'manual' });
  if (res.type === 'opaqueredirect') throw signInEnded(endedText(kind), 401, {});

  // Clone response so we can read it as text if JSON parsing fails
  const resClone = res.clone();
  let json;
  try {
    json = await res.json();
  } catch (parseError) {
    if (res.status === 401) throw signInEnded(endedText(kind), 401, {});
    const text = await resClone.text();
    throw new Error(`Server returned non-JSON response (${res.status}): ${text.substring(0, 100)}`);
  }

  if (res.status === 401) throw signInEnded(endedText(kind), 401, json);
  if (res.status === 403 && json.code === 'signin') throw signInEnded(json.error, 403, json);
  if (res.ok && signIn.ended && path !== '/api/site') readSite().catch(() => {});
  return { res, json };
}

/** GET /api/site: who is signed in, until when, and the token for changing requests. */
async function readSite(kind = 'read') {
  const { res, json } = await askSite('/api/site', undefined, kind);
  if (!res.ok) throw httpError(res, json);
  const opener = signIn.opener || json.user;
  tellSignIn({ site: json, opener, ended: false, ...(json.user.id === opener.id ? { token: json.csrfToken } : {}) });
  return json;
}

/**
 * Every changing request of the page. A 403 with the code 'csrf' means that nothing ran and that the sign-in is a newer
 * one: the request is sent once more with its token when it is the same user's.
 */
async function sendChange(path, init, kind = 'change') {
  const send = () => askSite(path, { ...init, headers: { ...init.headers, ...(signIn.token ? { 'X-CSRF-Token': signIn.token } : {}) } }, kind);
  const isCsrf = ({ res, json }) => res.status === 403 && json.code === 'csrf';
  let answer = await send();
  if (isCsrf(answer)) {
    let site;
    try {
      site = await readSite(kind);
    } catch (err) {
      if (err.signIn) throw err;
      throw signInError(unreadText(kind, err.message), 'unread', 403, answer.json);
    }
    if (site.user.id !== signIn.opener.id) throw signInError(otherUserText(kind, site.user.name, signIn.opener.name), 'other-user', 403, answer.json);
    answer = await send();
  }
  if (answer.res.status === 403 && ['csrf', 'origin', 'gate'].includes(answer.json.code)) throw httpError(answer.res, answer.json);
  return answer;
}

async function changeApi(method, endpoint, data, kind) {
  const { res, json } = await sendChange(`/api${endpoint}`, {
    method,
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  }, kind);
  if (!res.ok) throw httpError(res, json);
  return json;
}

// Whether the answer to a request never came. A 502, 503 or 504 that is not the bot's own JSON is a gateway's.
function answerLost(err) {
  if (err.signIn) return false;
  if (typeof err.status !== 'number') return true;
  return [502, 503, 504].includes(err.status) && typeof (err.body && err.body.success) !== 'boolean';
}

/**
 * What to tell of a change that threw: `done` completes "Can't confirm whether ...", `look` says where the outcome shows,
 * and `failed` stands before the reason of an answer that refused the change.
 */
function changeFailure(err, done, look, failed = '') {
  if (answerLost(err)) return { text: `Can't confirm whether ${done}: ${err.message.replace(/\.$/, '')}. ${look}`, type: 'warning', sticky: true };
  return err.signIn ? { text: err.message, type: 'error', sticky: true } : { text: failed + err.message, type: 'error', sticky: false };
}

function showChangeFailure(err, done, look, failed) {
  const { text, type, sticky } = changeFailure(err, done, look, failed);
  showToast(text, type, ...(sticky ? [{ sticky: true }] : []));
}

const api = {
  async get(endpoint) {
    const { res, json } = await askSite(`/api${endpoint}`, undefined, 'read');
    if (!res.ok) throw httpError(res, json);
    return json;
  },
  post: (endpoint, data = {}, kind) => changeApi('POST', endpoint, data, kind),
  put: (endpoint, data = {}, kind) => changeApi('PUT', endpoint, data, kind),
  delete: endpoint => changeApi('DELETE', endpoint),
  site: () => readSite(),
  /** Calls the listener with { site, opener, ended } at each change; returns the unsubscribe. */
  onSignIn(listener) {
    signIn.listeners.add(listener);
    return () => { signIn.listeners.delete(listener); };
  },
  async signOut() {
    const { res, json } = await sendChange('/auth/logout', { method: 'POST' });
    if (!res.ok || json.success === false) throw httpError(res, json);
  },
};
