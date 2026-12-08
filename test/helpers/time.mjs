// The factor on the config's time limits (each test's and each hook's, a child
// scenario step's default bound and a wait's default bound): 1, or 4 when the mutation gate reruns
// a mutant alone or runs the tests with no mutant (mutation/runner.mjs sets
// SMDB_TEST_TIME_SCALE), so a rerun that times out means the mutant hangs or
// slows the tests that much, and a slow machine fails a run with no mutant,
// which stops the gate, only when it is more than four times slower than the
// limits allow. A limit a test, hook, step or wait sets itself is not scaled.
export const TIME_SCALE = Math.max(1, Number(process.env.SMDB_TEST_TIME_SCALE) || 1);

// How long one child scenario step may take (helpers/child.ts). The child
// tier's test limit is 15 steps (vitest.config.ts), so in a test of up to 14
// steps a step that hangs fails by this bound before the test's own limit.
export const STEP_MS = 20_000 * TIME_SCALE;

// The bound of a vi.waitFor or vi.waitUntil that names no timeout (setup.ts), and of a test's own wait for real work
// (a write and its fsyncs, a copy, a flush): a busy machine took longer than 5 s to land one write.
export const WAIT_MS = 20_000 * TIME_SCALE;

// The reply gate's window (replyGate.ts _setConfirmWindowForTests) for a test world's ops and for every test of a file
// that calls useTestConfirmWindow (gateWindow.ts), in place of the product's 8 s CONFIRM_MS: a busy machine can take
// longer than 8 s to land a save, which those tests do not test.
export const CONFIRM_WINDOW_MS = 20_000 * TIME_SCALE;

// The notify-owner route's budget (managed.ts _setManagedTiming notifyMs) in a test that does not test that budget,
// in place of a short one: a busy machine can take longer than 600 ms to post. A test of the budget sets its own.
export const NOTIFY_MS = 10_000 * TIME_SCALE;

// The test limit of a file whose tests do real work that a busy machine slows several times over (a tsc run, fsynced
// copies of folder trees, buffers of tens of MiB, a forked child's real timers, a Postgres container's queries), in
// place of the config's 30 s.
export const HEAVY_TEST_MS = 90_000 * TIME_SCALE;

// How long a test waits for a real PostgresBackend to read ready: four tries at the backend's 30 s backoff cap.
export const PG_READY_MS = 120_000 * TIME_SCALE;
