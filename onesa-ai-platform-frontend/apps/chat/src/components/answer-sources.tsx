"use client";

import { citedDocuments } from "../../../../packages/api-client/saved-answer";
import { useText } from "../lib/i18n";

/**
 * One line per document behind an answer; pressing it opens the passages right there.
 * Passages come from uploaded files, so they appear as plain text, never as Markdown or HTML.
 */
export default function AnswerSources({ sources }: { sources: unknown }) {
  const t = useText();
  const documents = citedDocuments(sources);
  if (!documents.length) return null;
  return (
    <div className="sources">
      {t("Sources:", "Quellen:")}
      {documents.map(({ id, title, passages }) => (
        <details key={id}>
          <summary>{title}, {passages.length === 1 ? t("1 passage", "1 Textstelle") : t(`${passages.length} passages`, `${passages.length} Textstellen`)}</summary>
          {passages.map((passage, index) => <p key={index}>{passage.text}</p>)}
        </details>
      ))}
    </div>
  );
}
