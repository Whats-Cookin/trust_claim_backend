// Page and page-size from a query string, always within bounds.
export function boundedLimit(value: unknown, fallback = 50, max = 100): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
}
export function boundedPage(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 100000) : 1;
}
