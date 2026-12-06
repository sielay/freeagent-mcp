import { z } from "zod";
import { fromBase64, fromUtf8, sha256, toBase64Url, utf8 } from "../crypto/encoding.js";
import { MAX_PER_PAGE, type FreeAgentClient, type Query } from "../freeagent/client.js";

export class CursorError extends Error {
  override name = "CursorError";
}

const cursorShape = z.object({ p: z.number().int().min(1).max(100000), o: z.number().int().min(0).max(MAX_PER_PAGE - 1), f: z.string().max(32) }).strict();

async function filterHash(path: string, query: Query): Promise<string> {
  const entries = Object.entries(query)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return toBase64Url((await sha256(JSON.stringify([path, entries]))).slice(0, 12));
}

function encodeCursor(p: number, o: number, f: string): string {
  return toBase64Url(utf8(JSON.stringify({ p, o, f })));
}

function decodeCursor(cursor: string): z.infer<typeof cursorShape> {
  const bytes = fromBase64(cursor);
  if (!bytes) throw new CursorError("The cursor is not valid. Start again without a cursor.");
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new CursorError("The cursor is not valid. Start again without a cursor.");
  }
  const parsed = cursorShape.safeParse(json);
  if (!parsed.success) throw new CursorError("The cursor is not valid. Start again without a cursor.");
  return parsed.data;
}

export interface Collected<T> {
  items: T[];
  nextCursor: string | undefined;
  totalCount: number | undefined;
  /** True when the scan stopped at `maxPages` with rows left to check. */
  scanCapped: boolean;
}

export interface CollectOptions<T> {
  /** Local filter for what FreeAgent cannot filter. Raw positions still drive the cursor. */
  keep?: (item: T) => boolean;
  /** Most FreeAgent pages to read in one call. */
  maxPages?: number;
  /** Local filter values, so a cursor cannot be reused with different local filters. */
  localFilters?: Query;
}

/**
 * Fetches up to `limit` items across FreeAgent pages of 100, resuming from
 * `cursor`. A cursor only works with the same filters it was issued for.
 */
export async function collect<T>(
  client: FreeAgentClient,
  path: string,
  key: string,
  query: Query,
  limit: number,
  cursor: string | undefined,
  options: CollectOptions<T> = {},
): Promise<Collected<T>> {
  const hash = await filterHash(path, { ...query, ...Object.fromEntries(Object.entries(options.localFilters ?? {}).map(([k, v]) => [`local:${k}`, v])) });
  let page = 1;
  let offset = 0;
  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor);
    if (decoded.f !== hash) {
      throw new CursorError("The cursor belongs to a different query. Repeat the same filters or drop the cursor.");
    }
    page = decoded.p;
    offset = decoded.o;
  }
  const keep = options.keep ?? (() => true);
  const maxPages = options.maxPages ?? Math.ceil(limit / MAX_PER_PAGE) + 1;
  const items: T[] = [];
  let totalCount: number | undefined;
  for (let fetched = 0; fetched < maxPages; fetched++) {
    const result = await client.getPage<T>(path, key, query, page, MAX_PER_PAGE);
    totalCount = result.totalCount ?? totalCount;
    for (let i = offset; i < result.items.length; i++) {
      const item = result.items[i] as T;
      if (keep(item)) items.push(item);
      if (items.length >= limit) {
        const nextOffset = i + 1;
        if (nextOffset < result.items.length) {
          return { items, nextCursor: encodeCursor(page, nextOffset, hash), totalCount, scanCapped: false };
        }
        return {
          items,
          nextCursor: result.hasMore ? encodeCursor(page + 1, 0, hash) : undefined,
          totalCount,
          scanCapped: false,
        };
      }
    }
    if (!result.hasMore) return { items, nextCursor: undefined, totalCount, scanCapped: false };
    page += 1;
    offset = 0;
  }
  return { items, nextCursor: encodeCursor(page, 0, hash), totalCount, scanCapped: true };
}
