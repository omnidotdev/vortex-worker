/**
 * In-memory Redis double for dedup tests.
 *
 * Implements just what the dedup claim uses: `SET key value EX ttl NX` and
 * the compare-and-swap scripts run through `EVAL` (refresh, complete,
 * release; told apart by the command each script runs). Keys expire against
 * an injectable clock
 */

import type { DedupCache } from "../dedup";

type Entry = { value: string; expiresAt: number };

export const makeFakeRedis = () => {
  const entries = new Map<string, Entry>();
  const setCalls: { key: string; value: string; ttl: number }[] = [];
  let now = 0;
  let failNext: Error | null = null;
  let refreshes = 0;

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
      const isDelete = script.includes('"DEL"');
      const isRefresh = script.includes('"EXPIRE"');
      if (read(key) !== token) return isDelete || isRefresh ? 0 : null;
      if (isRefresh) {
        refreshes += 1;
        entries.set(key, {
          value: token,
          expiresAt: now + Number(value) * 1000,
        });
        return 1;
      }
      if (isDelete) {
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
    refreshes: () => refreshes,
    keys: () => [...entries.keys()].filter((key) => read(key) !== null),
    advance: (ms: number) => {
      now += ms;
    },
    failNextSet: (err: Error) => {
      failNext = err;
    },
  };
};
