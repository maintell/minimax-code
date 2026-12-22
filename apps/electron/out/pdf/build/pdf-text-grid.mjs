/**
 * Dense tabular PDFs can encode a row as hundreds of individually positioned
 * fragments. Preserve the 1:1 mapping used by search and accessibility, but
 * give equally spaced cells one shared coordinate system. Irregular, rotated,
 * RTL and marked text keep PDF.js's original per-fragment geometry.
 */
export function measureGridRow(items, index, styles) {
  const first = items[index];
  const size = first.transform[3];
  if (size <= 0 || !/^[!-~]+$/.test(first.str) || first.hasEOL || items[index + 1]?.str !== " ") return null;
  const second = items[index + 2];
  if (!second?.str) return null;
  const x = first.transform[4], y = first.transform[5];
  const stride = second.transform[4] - x;
  if (stride < first.width * 1.5 || first.width <= 0) return null;
  let end = index;
  let minWidth = first.width, maxWidth = first.width;
  for (let i = index; i < items.length; i++) {
    const item = items[i];
    if (!item.str || item.hasEOL || item.dir !== "ltr" || styles[item.fontName]?.vertical) break;
    const [sx, b, c, sy, left, baseline] = item.transform;
    if (sx !== size || sy !== size || b !== 0 || c !== 0 || baseline !== y) break;
    const offset = i - index;
    if (offset % 2) {
      if (item.str !== " ") break;
      continue;
    }
    if (item.str.length !== first.str.length || !/^[!-~]+$/.test(item.str) ||
        Math.abs(left - x - offset / 2 * stride) > 0.01) break;
    const low = Math.min(minWidth, item.width);
    const high = Math.max(maxWidth, item.width);
    if (!Number.isFinite(high) || high > low * 1.1 || high - low > 0.25) break;
    minWidth = low;
    maxWidth = high;
    end = i;
  }
  if (end - index < 14) return null;
  return { x, y, stride, end, size, cellWidth: (minWidth + maxWidth) / 2 };
}

export function appendGridRow(task, items, index, styles, ascent) {
  const run = measureGridRow(items, index, styles);
  if (!run) return 0;
  const { x, y, stride, end, size, cellWidth } = run;
  const first = items[index];
  // Use a fixed, non-subpixel reference font. The page scale multiplies both
  // axes, so zoom doesn't accumulate a rounding error from column to column.
  const ctx = task._layoutTextParams.ctx;
  ctx.save();
  ctx.font = "16px monospace";
  const width = ctx.measureText(first.str).width;
  ctx.restore();
  if (!width) return 0;
  const scaleX = cellWidth / width;
  const top = task._transform[5] - y - size * ascent("monospace");
  const row = document.createElement("div");
  row.className = "pdfGridRow";
  row.style.left = (100 * (x + task._transform[4]) / task._pageWidth) + "%";
  row.style.top = (100 * top / task._pageHeight) + "%";
  row.style.wordSpacing = "calc(" + (stride / scaleX) + "px - " + (first.str.length + 1) + "ch)";
  row.style.transform = "scale(calc(var(--scale-factor) * " + scaleX + "),calc(var(--scale-factor) * " + (size / 16) + "))";
  for (let i = index; i <= end; i++) {
    const span = document.createElement("span");
    span.textContent = items[i].str;
    row.append(span);
    task._textDivs.push(span);
    task._textContentItemsStr.push(items[i].str);
  }
  task._container.append(row);
  return end - index + 1;
}

// Cell offsets are unscaled and relative to the row. Match and scrollport
// bounds share the same viewport, even when the page is zoomed or rotated.
export function scrollGridMatchIntoView(element, offsetLeft, offsetTop) {
  if (!element.parentElement?.classList.contains("pdfGridRow")) return false;
  const match = element.querySelector(".highlight.selected");
  const viewport = element.closest("#viewerContainer");
  if (!match || !viewport) return false;
  const hit = match.getBoundingClientRect();
  const bounds = viewport.getBoundingClientRect();
  viewport.scrollLeft += hit.left - bounds.left - viewport.clientLeft +
    Math.max(offsetLeft, -viewport.clientWidth / 2);
  viewport.scrollTop += hit.top - bounds.top - viewport.clientTop + offsetTop;
  return true;
}
