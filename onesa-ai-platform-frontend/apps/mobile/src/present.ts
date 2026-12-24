import type { Text } from './locale.ts';

const germanTools: Record<string, string> = {
  text_stats: 'Textstatistik', arithmetic: 'Rechnen', knowledge_search: 'Wissenssuche', work_report: 'KI-Arbeitsbericht',
};
const englishTools: Record<string, string> = { work_report: 'AI work report' };
const sentence = (name: string) => { const words = name.replaceAll('_', ' '); return words.charAt(0).toUpperCase() + words.slice(1); };

export function toolName(name: string, t: Text): string {
  const english = englishTools[name] ?? sentence(name);
  return t(english, germanTools[name] ?? english);
}

export function runStatus(status: string, t: Text): string {
  const states: Record<string, string> = {
    completed: t('Completed', 'Abgeschlossen'), failed: t('Failed', 'Fehlgeschlagen'),
    running: t('Running', 'Läuft'), cancelled: t('Cancelled', 'Abgebrochen'),
  };
  return states[status] ?? status;
}

const fieldName = (name: string, t: Text) => {
  const names: Record<string, string> = {
    words: t('Words', 'Wörter'), characters: t('Characters', 'Zeichen'), result: t('Result', 'Ergebnis'),
  };
  return names[name] ?? sentence(name);
};

/** A saved run step in plain lines. Values the app does not know are shown as they were saved. */
export function runStep(step: Record<string, unknown>, t: Text): { title: string; lines: string[] } {
  const title = typeof step.tool === 'string' ? toolName(step.tool, t) : runStatus(String(step.status ?? ''), t) || t('Step', 'Schritt');
  if (step.status === 'failed') return { title, lines: [typeof step.error === 'string' ? step.error : t('This step failed.', 'Dieser Schritt ist fehlgeschlagen.')] };
  const result = step.result;
  if (result === undefined || result === null) return { title, lines: [] };
  if (typeof result !== 'object' || Array.isArray(result)) return { title, lines: [JSON.stringify(result)] };
  if (step.tool === 'work_report' && 'text' in result && typeof result.text === 'string') return { title, lines: [result.text] };
  return { title, lines: Object.entries(result).map(([name, value]) => `${fieldName(name, t)}: ${typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`) };
}

export function searchMethod(backend: string, t: Text): string {
  return backend.startsWith('lexical') ? t('Keyword search', 'Stichwortsuche') : t('Configured embedding model', 'Eingerichtetes Indexierungsmodell');
}

export function fileType(media: string): string {
  return media === 'application/pdf' ? 'PDF' : media === 'text/plain' ? 'Text' : media;
}

export const days = (count: number, t: Text) => t(`${count} ${count === 1 ? 'day' : 'days'}`, `${count} ${count === 1 ? 'Tag' : 'Tage'}`);

/** German number pads offer a comma as the decimal key; every other form keeps its strict reading. */
export function amount(value: string): number {
  const text = value.trim();
  return text ? Number(/^\d+,\d{1,2}$/.test(text) ? text.replace(',', '.') : text) : Number.NaN;
}
