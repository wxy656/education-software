const shapes = {
  book: '<path d="M12 6.5C9.5 4.5 6.5 4 3 4.5v14c3.5-.5 6.5 0 9 2 2.5-2 5.5-2.5 9-2v-14c-3.5-.5-6.5 0-9 2v14"/><path d="M6.5 9c1 0 1.8.2 2.5.5M15 9.5c.7-.3 1.5-.5 2.5-.5"/>',
  settings: '<path d="M10 3h4l.5 2.5 1.7.7 2.2-1.4 2.8 2.8-1.4 2.2.7 1.7 2.5.5v2l-2.5.5-.7 1.7 1.4 2.2-2.8 2.8-2.2-1.4-1.7.7-.5 2.5h-4l-.5-2.5-1.7-.7-2.2 1.4-2.8-2.8 1.4-2.2-.7-1.7L1 14v-2l2.5-.5.7-1.7-1.4-2.2 2.8-2.8 2.2 1.4 1.7-.7z" transform="translate(0 -1)"/><circle cx="12" cy="12" r="3"/>',
  back: '<path d="m12 5-7 7 7 7m-7-7h14"/>',
  forward: '<path d="m12 5 7 7-7 7m7-7H5"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  play: '<path d="m8 5 12 7-12 7z"/>',
  audio: '<path d="M11 5 6 9H3v6h3l5 4zM15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/>',
  mute: '<path d="M11 5 6 9H3v6h3l5 4zM16 9l5 6m0-6-5 6"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  mic: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21m-3 0h6"/>',
  spark: '<path d="M10 3c0 4.5 2.5 7 7 7-4.5 0-7 2.5-7 7 0-4.5-2.5-7-7-7 4.5 0 7-2.5 7-7zm8 11c0 2 1 3 3 3-2 0-3 1-3 3 0-2-1-3-3-3 2 0 3-1 3-3z"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  cross: '<path d="m6 6 12 12M18 6 6 18"/>',
  trophy: '<path d="M8 3h8v7a4 4 0 0 1-8 0zm0 2H4v2a4 4 0 0 0 4 4m8-6h4v2a4 4 0 0 1-4 4m-4 3v5m-5 2h10m-8 0 1-2h4l1 2"/>',
  eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/>',
  keyboard: '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M6.5 9.5h.1m3.6 0h.1m3.6 0h.1m3.6 0h.1M6.5 14h.1m3.4 0h7.5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  upload: '<path d="M12 15V3m-4 4 4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5"/>',
  refresh: '<path d="M20 10a8 8 0 1 0-2.4 8.1M20 4v6h-6"/>',
  fullscreen: '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/>',
  cursor: '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2"/>',
  scroll: '<path d="M12 3v18M8 7l4-4 4 4m-8 10 4 4 4-4"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 4H6a2 2 0 0 0-2 2v10"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1"/>',
} as const;

export type IconName = keyof typeof shapes;

export function iconSvg(name: IconName, className = '') {
  const classes = className ? `icon ${className}` : 'icon';
  return `<svg class="${classes}" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${shapes[name]}</svg>`;
}
