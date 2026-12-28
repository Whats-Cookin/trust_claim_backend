import qrcode from 'qrcode-generator';
import fs from 'fs';
import path from 'path';

const PLUM = '#3f2534';
// The logo's own shapes, so it stays sharp at any size.
const LOGO = fs.readFileSync(path.join(process.cwd(), 'assets', 'logo.svg'), 'utf8').replace(/<svg[^>]*>|<\/svg>|<\?xml[^>]*>/g, '');
const LOGO_BOX = '0 0 442.38 437.51';

/** QR code in dots with our logo in the middle. Error level Q leaves room for the logo; 4 squares of clear border. */
export function qrSvg(url: string): string {
  const code = qrcode(0, 'Q');
  code.addData(url);
  code.make();
  const n = code.getModuleCount();
  const mid = n / 2;
  const hole = n * 0.15;
  const inCorner = (r: number, c: number) => (r < 7 && (c < 7 || c > n - 8)) || (r > n - 8 && c < 7);

  let marks = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (code.isDark(r, c) && !inCorner(r, c) && Math.hypot(r + 0.5 - mid, c + 0.5 - mid) >= hole + 0.6) {
        marks += `<circle cx="${c + 0.5}" cy="${r + 0.5}" r=".52"/>`;
      }
    }
  }
  const box = (x: number, y: number, w: number, R: number) =>
    `M${x + R} ${y}h${w - 2 * R}a${R} ${R} 0 0 1 ${R} ${R}v${w - 2 * R}a${R} ${R} 0 0 1 ${-R} ${R}h${-(w - 2 * R)}a${R} ${R} 0 0 1 ${-R} ${-R}v${-(w - 2 * R)}a${R} ${R} 0 0 1 ${R} ${-R}z`;
  for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    marks += `<path fill-rule="evenodd" d="${box(x, y, 7, 2.4)}${box(x + 1, y + 1, 5, 1.6)}"/><path d="${box(x + 2, y + 2, 3, 1.2)}"/>`;
  }
  const size = n + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ${size} ${size}" width="${size * 8}" height="${size * 8}"><path fill="#fff" d="M-4-4h${size}v${size}h${-size}z"/><g fill="${PLUM}">${marks}</g><svg x="${mid - hole}" y="${mid - hole}" width="${2 * hole}" height="${2 * hole}" viewBox="${LOGO_BOX}">${LOGO}</svg></svg>`;
}
