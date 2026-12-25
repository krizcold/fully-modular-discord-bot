// The record's file of NB103 in memory: what a keeper reads, writes and removes, with switches that make each step fail.
import type { TieFile } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';

export interface FakeTieFile {
  file: TieFile;
  /** The file's text; null when there is no file. */
  text(): string | null;
  set(text: string | null): void;
  failRead: string | null;
  failWrite: string | null;
  failRemove: string | null;
  writes: number;
  removes: number;
}

export function fakeTieFile(initial: string | null = null): FakeTieFile {
  let held = initial;
  const fail = (message: string | null) => { if (message !== null) throw new Error(message); };
  const fake: FakeTieFile = {
    file: {
      read: () => { fail(fake.failRead); return held; },
      write: text => { fail(fake.failWrite); held = text; fake.writes += 1; },
      remove: () => { fail(fake.failRemove); held = null; fake.removes += 1; },
    },
    text: () => held,
    set: text => { held = text; },
    failRead: null, failWrite: null, failRemove: null, writes: 0, removes: 0,
  };
  return fake;
}
