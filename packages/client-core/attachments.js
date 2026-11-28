/**
 * Unified attachment list protocol shared by Web and Mobile (§11.1).
 */

export const ATTACH_HEADING = '附件（已放在工作目录下）：';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif|svg)$/i;

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function isImageName(name) {
  return IMAGE_EXT.test(name);
}

export function attachmentSuffix(list) {
  if (!list.length) return '';
  const lines = list.map((a) => `- ${a.relative}（${fmtBytes(a.bytes)}）`);
  return `\n\n${ATTACH_HEADING}\n${lines.join('\n')}`;
}

export function splitAttachments(text) {
  const marker = `\n\n${ATTACH_HEADING}\n`;
  const head = `${ATTACH_HEADING}\n`;
  const at = text.lastIndexOf(marker);
  const from = at >= 0 ? at + marker.length : (text.startsWith(head) ? head.length : -1);
  if (from < 0) return { body: text, files: [] };
  const bodyEnd = at >= 0 ? at : 0;

  const lines = text.slice(from).split('\n').filter((l) => l.trim());
  const files = [];
  for (const line of lines) {
    const m = /^-\s+(.+?)（[^）]*）$/.exec(line.trim());
    if (!m) return { body: text, files: [] };
    const relative = m[1];
    const label = relative.split(/[\\/]/).pop() || relative;
    files.push({ relative, label, isImage: IMAGE_EXT.test(relative) });
  }
  if (!files.length) return { body: text, files: [] };
  return { body: text.slice(0, bodyEnd), files };
}
