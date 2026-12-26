// The country of an IP address, from the table in src/ipCountry (SOURCE.txt there). No address leaves the process.

import { promises as fs } from 'fs';
import { isIP } from 'net';
import * as path from 'path';
import { Reader, type CountryResponse } from 'mmdb-lib';

export interface Country {
  code: string;
  name: string;
}

// The build copies no .mmdb into dist, so both src/ and dist/ read the one in src/, which the image holds.
export const COUNTRY_TABLE = path.resolve(__dirname, '../../../../src/ipCountry/dbip-country-lite.mmdb');

/** A lookup that opens the table at its first call and keeps it. A table it cannot read is one log line, and every answer is null. */
export function countryLookup(file: string): (address: string) => Promise<Country | null> {
  let table: Promise<Reader<CountryResponse> | null> | null = null;
  const unreadable = (error: unknown): null => {
    console.error(`[AccessLog] The country table ${file} could not be read (${error instanceof Error ? error.message : error}): messages about the devs' site say "unknown country" until the bot restarts with a good one`);
    table = Promise.resolve(null);
    return null;
  };
  return async address => {
    if (isIP(address) === 0) return null;
    table ??= fs.readFile(file).then(bytes => new Reader<CountryResponse>(bytes)).catch(unreadable);
    const reader = await table;
    if (!reader) return null;
    try {
      const country = reader.get(address)?.country;
      const name = country?.names?.en?.trim();
      return country?.iso_code && name ? { code: country.iso_code, name } : null;
    } catch (error) {
      return unreadable(error);
    }
  };
}

export const countryOf = countryLookup(COUNTRY_TABLE);
