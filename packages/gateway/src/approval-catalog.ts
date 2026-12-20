import { canonicalSha256 } from '@sudowall/core';

export const MAX_LIST_PAGES = 100;

type Listing = {
  digests: Map<string, string>;
  cursors: Set<string>;
  next?: string;
};

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

// Some aggregators explicitly label a response incomplete without a next cursor.
export function validToolPage(
  result: unknown,
): result is { tools: Record<string, unknown>[]; nextCursor?: string } {
  if (!record(result) || !Array.isArray(result['tools']) || !result['tools'].every(record))
    return false;
  const meta = result['_meta'];
  const status = record(meta) ? meta['app.1mcp/capability-pagination'] : undefined;
  if (record(status) && (status['partial'] === true || status['complete'] === false)) return false;
  const next = result['nextCursor'];
  return next === undefined || (typeof next === 'string' && next.length > 0);
}

/** A session owns one of these per upstream, keyed by the original tool name. */
export class ApprovalCatalog {
  private generation = 0;
  private complete = false;
  private definitions = new Map<string, { digest: string }>();
  private pages: Listing | undefined;

  get isComplete(): boolean {
    return this.complete;
  }

  invalidate(): void {
    this.generation++;
    this.complete = false;
    this.pages = undefined;
  }

  /** Accept only an answer to this request, in this cursor chain, once. */
  begin(cursor?: unknown): (result: unknown) => boolean {
    const chain =
      cursor === undefined
        ? { digests: new Map<string, string>(), cursors: new Set<string>() }
        : this.pages?.next === cursor
          ? this.pages
          : undefined;
    this.invalidate();
    const requested = this.generation;
    return (result) => {
      if (this.generation !== requested || !chain) return false;
      this.generation++;
      if (!validToolPage(result)) return false;
      const next = result.nextCursor;
      if (
        next !== undefined &&
        (chain.cursors.has(next) || chain.cursors.size >= MAX_LIST_PAGES - 1)
      )
        return false;
      for (const tool of result['tools']) {
        if (
          typeof tool['name'] !== 'string' ||
          !tool['name'] ||
          !record(tool['inputSchema']) ||
          (tool['description'] !== undefined && typeof tool['description'] !== 'string') ||
          chain.digests.has(tool['name'])
        )
          return false;
        chain.digests.set(tool['name'], canonicalSha256(tool));
      }
      if (next !== undefined) {
        chain.cursors.add(next);
        this.pages = { ...chain, next };
      } else {
        // Carry identity only across consecutive complete lists. A tool
        // removed and then restored cannot inherit the original decision.
        const definitions = new Map<string, { digest: string }>();
        for (const [name, digest] of chain.digests) {
          const prior = this.definitions.get(name);
          definitions.set(name, prior?.digest === digest ? prior : { digest });
        }
        this.definitions = definitions;
        this.complete = true;
      }
      return true;
    };
  }

  /** Snapshot before the first wait. Never look up the call by its exposed alias. */
  bind(name: string): () => boolean {
    // Preserve direct calls in sessions with no discovery activity. The first
    // notification or listing invalidates such a pending, unbound decision.
    if (this.generation === 0) return () => this.generation === 0;
    const shown = this.complete ? this.definitions.get(name) : undefined;
    return () => shown !== undefined && this.complete && this.definitions.get(name) === shown;
  }
}
