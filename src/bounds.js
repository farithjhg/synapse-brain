/**
 * A number from outside (a query string, a tool argument) kept within
 * [min, max]. Anything that is not a finite number (missing, "abc", NaN)
 * becomes the fallback, so a bad value never reaches SQL or a slice.
 */
export function bounded(value, fallback, min, max) {
  const number = value === null || value === undefined || value === '' ? NaN : Number(value)
  const chosen = Number.isFinite(number) ? number : Number(fallback)
  return Math.max(min, Math.min(max, chosen))
}
