export type PageOptions = { limit?: number; cursor?: string; all?: boolean; json?: boolean };

type Page = {
  data: unknown[];
  pagination: { hasMore: boolean } & ({ cursor: string | null } | { nextCursor: string | null });
};

// Collect before printing so a failed later request can't look like a complete export.
export async function readPages<P extends Page>(
  { all, cursor, limit }: PageOptions,
  fetchPage: (page: { limit?: number; cursor?: string }) => Promise<P>,
): Promise<P> {
  if (!all) return fetchPage({ limit, cursor });

  const seen = new Set(cursor ? [cursor] : []);
  const data: unknown[] = [];
  let bytes = 0;
  for (let count = 1; ; count++) {
    const page = await fetchPage({ limit, cursor });
    const { pagination } = page;
    if (!Array.isArray(page.data) || typeof pagination?.hasMore !== "boolean") {
      throw new Error("Invalid page returned while reading --all.");
    }
    bytes += Buffer.byteLength(JSON.stringify(page.data));
    if (bytes > 64 * 1024 * 1024) throw new Error("Result exceeds 64 MiB. Use filters or page manually with --cursor.");
    data.push(...page.data);
    if (!pagination.hasMore) return { ...page, data };
    cursor = ("nextCursor" in pagination ? pagination.nextCursor : pagination.cursor) ?? undefined;
    if (typeof cursor !== "string" || !cursor || seen.has(cursor)) {
      throw new Error("Missing or repeated pagination cursor while reading --all.");
    }
    if (count >= 10_000) throw new Error("Too many pages for --all. Increase --limit or page manually with --cursor.");
    seen.add(cursor);
  }
}
