/**
 * In-memory Redis double for dedup tests.
 *
 * Implements just what the dedup claim uses: `SET key value EX ttl NX` and
 * the two compare-and-swap scripts run through `EVAL` (told apart by whether
 * the script deletes). Keys expire against an injectable clock
 */

import type { DedupCache } from "../dedup";

type Entry = { value: string; expiresAt: number };

export const makeFakeRedis = () => {
  const entries = new Map<string, Entry>();
  const setCalls: { key: string; value: string; ttl: number }[] = [];
  let now = 0;
  let failNext: Error | null = null;

  const read = (key: string): string | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      entries.delete(key);
      return null;
    }
    return entry.value;
  };

  const write = (key: string, value: string, ttl: number) => {
    setCalls.push({ key, value, ttl });
    entries.set(key, { value, expiresAt: now + ttl * 1000 });
  };

  const cache = {
    set: async (
      key: string,
      value: string,
      _ex: "EX",
      ttl: number,
      _nx: "NX",
    ) => {
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      if (read(key) !== null) return null;
      write(key, value, ttl);
      return "OK";
    },
    eval: async (
      script: string,
      _numKeys: number,
      key: string,
      token: string,
      value?: string,
      ttl?: number,
    ) => {
      if (read(key) !== token) return script.includes('"DEL"') ? 0 : null;
      if (script.includes('"DEL"')) {
        entries.delete(key);
        return 1;
      }
      write(key, String(value), Number(ttl));
      return "OK";
    },
  } as unknown as DedupCache;

  return {
    cache,
    setCalls,
    get: read,
    keys: () => [...entries.keys()].filter((key) => read(key) !== null),
    advance: (ms: number) => {
      now += ms;
    },
    failNextSet: (err: Error) => {
      failNext = err;
    },
  };
};
