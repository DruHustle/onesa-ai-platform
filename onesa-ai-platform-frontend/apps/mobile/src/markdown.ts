/** A small reader for the Markdown that answers use. Text only: links stay text and nothing is fetched. */
export type Inline = { text: string; bold?: true; italic?: true; code?: true };
export type Block =
  | { kind: 'paragraph' | 'heading'; text: Inline[] }
  | { kind: 'item'; marker: string; depth: number; text: Inline[] }
  | { kind: 'code'; code: string }
  | { kind: 'table'; rows: Inline[][][] };

const token = /`([^`\n]+)`|\*\*([^\s*](?:[^*]*[^\s*])?)\*\*|\*([^\s*](?:[^*\n]*[^\s*])?)\*|\[([^\]\n]+)\]\(([^()\s]+)\)/g;

export function inline(value: string, style: Omit<Inline, 'text'> = {}): Inline[] {
  const parts: Inline[] = [];
  let last = 0;
  const plain = (text: string) => { if (text) parts.push({ ...style, text }); };
  for (const match of value.matchAll(token)) {
    plain(value.slice(last, match.index));
    if (match[1] !== undefined) parts.push({ ...style, text: match[1], code: true });
    else if (match[2] !== undefined) parts.push(...inline(match[2], { ...style, bold: true }));
    else if (match[3] !== undefined) parts.push(...inline(match[3], { ...style, italic: true }));
    else plain(match[4] === match[5] ? match[5] : `${match[4]} (${match[5]})`);
    last = match.index + match[0].length;
  }
  plain(value.slice(last));
  return parts;
}

const tableRow = /^\s*\|.*\|\s*$/;
const tableRule = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;
const cells = (line: string) => line.trim().slice(1, -1).split('|').map(cell => inline(cell.trim()));

export function blocks(value: string): Block[] {
  const result: Block[] = [], lines = value.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  const flush = () => { if (paragraph.length) result.push({ kind: 'paragraph', text: inline(paragraph.join('\n')) }); paragraph = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i]);
      result.push({ kind: 'code', code: code.join('\n') });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const heading = /^#{1,6}\s+(.+)$/.exec(line), item = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.+)$/.exec(line);
    if (heading) { flush(); result.push({ kind: 'heading', text: inline(heading[1]) }); }
    else if (item) {
      flush();
      result.push({ kind: 'item', marker: /\d/.test(item[2]) ? item[2] : '•', depth: Math.min(3, Math.floor(item[1].length / 2)), text: inline(item[3]) });
    } else if (tableRow.test(line) && tableRule.test(lines[i + 1] ?? '')) {
      flush();
      const rows = [cells(line)];
      i++;
      while (tableRow.test(lines[i + 1] ?? '')) rows.push(cells(lines[++i]));
      result.push({ kind: 'table', rows });
    } else paragraph.push(line);
  }
  flush();
  return result;
}
