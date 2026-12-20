// Shared inline SVG glyphs. Built with createElementNS only — YouTube Music
// enforces Trusted Types, so any innerHTML assignment throws.
const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgIcon(paths: string[], stroke = false): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', stroke ? 'none' : 'currentColor');
  if (stroke) {
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
  }
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

export function clone(icon: SVGElement): SVGElement {
  return icon.cloneNode(true) as SVGElement;
}

/** The app mark: a luminous blue→violet "V", same palette as the logo. */
export function markIcon(): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const defs = document.createElementNS(SVG_NS, 'defs');
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', 'ys-mark-grad');
  grad.setAttribute('x1', '0');
  grad.setAttribute('y1', '0');
  grad.setAttribute('x2', '1');
  grad.setAttribute('y2', '1');
  const top = document.createElementNS(SVG_NS, 'stop');
  top.setAttribute('offset', '0');
  top.setAttribute('stop-color', '#6f9bff');
  const bottom = document.createElementNS(SVG_NS, 'stop');
  bottom.setAttribute('offset', '1');
  bottom.setAttribute('stop-color', '#9680eb');
  grad.append(top, bottom);
  defs.appendChild(grad);
  svg.appendChild(defs);
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M5 4.5 12 19.5 19 4.5');
  p.setAttribute('stroke', 'url(#ys-mark-grad)');
  p.setAttribute('stroke-width', '3');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(p);
  return svg;
}

export const ICON: Record<string, SVGElement> = {
  mark: markIcon(),
  prev: svgIcon(['M6 6h2v12H6zM9.5 12l8.5 6V6z']),
  play: svgIcon(['M8 5v14l11-7z']),
  pause: svgIcon(['M6 5h4v14H6zM14 5h4v14h-4z']),
  next: svgIcon(['M16 6h2v12h-2zM5.5 6l9 6-9 6z']),
  shuffle: svgIcon(['M4 5h4l12 14h0M4 19h4L20 5'], true),
  video: svgIcon(['M4 5h16v14H4zm6 4v6l5-3z']),
  theme: svgIcon(['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 2a7 7 0 1 1 0 14z']),
  eq: svgIcon(['M5 19V9h2v10zm4 0V5h2v14zm4 0v-8h2v8zm4 0V7h2v12z']),
  widgets: svgIcon(['M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z']),
  expand: svgIcon(['M4 4h7v7H4zM13 13h7v7h-7z']),
  min: svgIcon(['M5 11h14v2H5z']),
  max: svgIcon(['M4 4h16v16H4zm2 2v12h12V6z']),
  close: svgIcon(['M6 5l14 14M20 5L6 19'], true),
  search: svgIcon(['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M16.5 16.5 21 21'], true),
  home: svgIcon(['M12 4 4 11h2v8h4v-5h4v5h4v-8h2z']),
  library: svgIcon(['M4 5h4v14H4zM10 5h4v14h-4zM16 5l4 14-3 1z']),
  settings: svgIcon(
    [
      'M3 7h9M19 7h2M3 12h5M14 12h7M3 17h9M19 17h2',
      'M17 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM11 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM17 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
    ],
    true
  ),
  user: svgIcon(['M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', 'M4 20c1.6-3.4 4.4-5 8-5s6.4 1.6 8 5'], true),
  refresh: svgIcon(['M20 12a8 8 0 1 1-2.4-5.7', 'M20 4v5h-5'], true),
  folder: svgIcon(['M3 6h6l2 2h10v10H3z']),
  like: svgIcon(['M7 10v10H4V10zm3-1 4-6c1.4 0 2.4 1.1 2.4 2.4V9h4.2c1.2 0 2 1 1.8 2.2l-1.2 6c-.2 1-1.1 1.8-2.2 1.8H10z']),
  volume: svgIcon(['M4 9h3l4-4v14l-4-4H4z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M18 6a8 8 0 0 1 0 12'], true),
  repeat: svgIcon(['M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z']),
  panel: svgIcon(['M3 5h18v14H3z', 'M10 5v14'], true),
  back: svgIcon(['M20 11H7.8l4.6-4.6L11 5l-7 7 7 7 1.4-1.4L7.8 13H20z']),
  playlist: svgIcon(['M4 7h11M4 12h8M4 17h6', 'M18 13v7M14.5 16.5h7'], true),
};
