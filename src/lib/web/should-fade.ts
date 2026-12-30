/**
 * Right-edge fade only while chips actually overflow AND more lies to the
 * right: a chip cut at the edge must never read as a complete name.
 * 1px tolerance for fractional layout widths.
 */
export function shouldFade(scrollWidth: number, clientWidth: number, scrollLeft: number): boolean {
  if (!(clientWidth > 0) || scrollWidth <= clientWidth + 1) return false;
  return scrollLeft + clientWidth < scrollWidth - 1;
}
