"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRecordPage, RecordPageControls } from "../../lib/record-page";
import { pageText, useText } from "../../lib/i18n";
import RequireSession from "../../components/require-session";
import FeatureShell from "../../components/feature-shell";
import { uploadDocument } from "../../lib/uploads";
import {
  api,
  type DocumentMetadata as Document,
  type DocumentDetail,
  type KnowledgeSource as Source,
} from "../../lib/api";
import styles from "./knowledge.module.css";

type SearchState =
  | { status: "idle" | "cleared" }
  | { status: "pending"; query: string }
  | { status: "complete"; query: string; sources: Source[] }
  | { status: "error"; query: string; message: string };
type Mutation = {
  kind: "upload" | "delete" | "reindex";
  title: string;
  id?: string;
};
type PendingMutation = Mutation & { controller: AbortController };
type PendingPreview = {
  id: string;
  title: string;
  controller: AbortController;
};
const errorMessage = (reason: unknown) =>
  reason instanceof Error
    ? reason.message
    : pageText("The request could not be completed. Try again.", "Die Anfrage konnte nicht abgeschlossen werden. Versuchen Sie es erneut.");

export default function Knowledge() {
  const t = useText();
  return (
    <RequireSession destination="/knowledge" title={t("Your knowledge", "Ihr Wissen")}>
      <KnowledgeWorkspace />
    </RequireSession>
  );
}

function KnowledgeWorkspace() {
  const t = useText();
  const page = useRecordPage<Document>(
    "/knowledge/documents",
    "session",
    "documents",
  );
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<SearchState>({ status: "idle" });
  const searchRequest = useRef<AbortController | null>(null);
  const [mutation, setMutation] = useState<Mutation | null>(null);
  const mutationRequest = useRef<PendingMutation | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<DocumentDetail | null>(null);
  const [previewLoading, setPreviewLoading] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [previewError, setPreviewError] = useState("");
  const previewRequest = useRef<PendingPreview | null>(null);
  const previewTrigger = useRef<HTMLButtonElement | null>(null);
  const documentsHeading = useRef<HTMLHeadingElement | null>(null);

  useEffect(
    () => () => {
      searchRequest.current?.abort();
      searchRequest.current = null;
      previewRequest.current?.controller.abort();
      previewRequest.current = null;
      mutationRequest.current?.controller.abort();
      mutationRequest.current = null;
    },
    [],
  );

  function clearPreview() {
    previewRequest.current?.controller.abort();
    previewRequest.current = null;
    setPreview(null);
    setPreviewLoading(null);
    setPreviewError("");
  }

  function beginMutation(action: Mutation) {
    if (mutationRequest.current) return null;
    const pending = { ...action, controller: new AbortController() };
    mutationRequest.current = pending;
    setMutation(action);
    setError("");
    setNotice("");
    // A document change invalidates both completed and still-pending read results.
    searchRequest.current?.abort();
    searchRequest.current = null;
    setSearch((current) =>
      current.status === "idle" ? current : { status: "cleared" },
    );
    clearPreview();
    previewTrigger.current = null;
    return pending;
  }

  function isCurrentMutation(pending: PendingMutation): boolean {
    return mutationRequest.current === pending;
  }

  function finishMutation(pending: PendingMutation) {
    if (!isCurrentMutation(pending)) return;
    mutationRequest.current = null;
    setMutation(null);
  }

  async function upload(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutationRequest.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get("file");
    const pending = beginMutation({
      kind: "upload",
      title: file instanceof File ? file.name : t("document", "Dokument"),
    });
    if (!pending) return;
    try {
      const limit = Number(process.env.NEXT_PUBLIC_MAX_UPLOAD_BYTES || 5242880);
      if (file instanceof File && file.size > limit) {
        throw new Error(
          t(`Maximum file size is ${Math.floor(limit / 1048576)} MiB`, `Die maximale Dateigröße beträgt ${Math.floor(limit / 1048576)} MiB`),
        );
      }
      await uploadDocument(data, pending.controller.signal);
      if (!isCurrentMutation(pending)) return;
      form.reset();
      setNotice(
        t(`Uploaded “${pending.title}”. You can now search it or ask about it in Chat.`, `„${pending.title}“ wurde hochgeladen. Sie können es jetzt durchsuchen oder im Chat danach fragen.`),
      );
      page.reload();
    } catch (reason) {
      if (isCurrentMutation(pending)) setError(errorMessage(reason));
    } finally {
      finishMutation(pending);
    }
  }

  async function searchDocuments(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (searchRequest.current || mutationRequest.current) return;
    const submitted = query.trim();
    if (!submitted) return;
    const pending = new AbortController();
    searchRequest.current = pending;
    // Results always belong to this immutable submitted query, never to a later draft.
    setSearch({ status: "pending", query: submitted });
    try {
      const response = await api("POST /knowledge/search", {
        body: { query: submitted, limit: 5 },
        signal: pending.signal,
      });
      if (searchRequest.current === pending) {
        setSearch({
          status: "complete",
          query: submitted,
          sources: response.sources,
        });
      }
    } catch (reason) {
      if (searchRequest.current === pending) {
        setSearch({
          status: "error",
          query: submitted,
          message: errorMessage(reason),
        });
      }
    } finally {
      if (searchRequest.current === pending) searchRequest.current = null;
    }
  }

  async function remove(document: Document, trigger: HTMLButtonElement) {
    if (
      mutationRequest.current ||
      !window.confirm(t("Delete this document and its search index?", "Dieses Dokument und seinen Suchindex löschen?"))
    )
      return;
    const pending = beginMutation({
      kind: "delete",
      id: document.id,
      title: document.title,
    });
    if (!pending) return;
    try {
      await api("DELETE /knowledge/documents/{identifier}", {
        params: { identifier: document.id },
        signal: pending.controller.signal,
      });
      if (!isCurrentMutation(pending)) return;
      page.setItems((items) => items.filter((item) => item.id !== document.id));
      page.reload();
      setNotice(t(`Deleted “${document.title}” and its search index.`, `„${document.title}“ und sein Suchindex wurden gelöscht.`));
      if (
        window.document.activeElement === trigger ||
        window.document.activeElement === window.document.body
      ) {
        documentsHeading.current?.focus({ preventScroll: true });
      }
    } catch (reason) {
      if (isCurrentMutation(pending)) setError(errorMessage(reason));
    } finally {
      finishMutation(pending);
    }
  }

  async function inspect(document: Document, trigger: HTMLButtonElement) {
    if (mutationRequest.current || previewRequest.current?.id === document.id)
      return;
    clearPreview();
    const pending = {
      id: document.id,
      title: document.title,
      controller: new AbortController(),
    };
    previewRequest.current = pending;
    previewTrigger.current = trigger;
    setPreviewLoading({ id: document.id, title: document.title });
    try {
      const detail = await api("GET /knowledge/documents/{identifier}", {
        params: { identifier: document.id },
        signal: pending.controller.signal,
      });
      if (previewRequest.current === pending) setPreview(detail);
    } catch (reason) {
      if (previewRequest.current === pending)
        setPreviewError(errorMessage(reason));
    } finally {
      if (previewRequest.current === pending) {
        previewRequest.current = null;
        setPreviewLoading(null);
      }
    }
  }

  async function reindex(document: Document) {
    const pending = beginMutation({
      kind: "reindex",
      id: document.id,
      title: document.title,
    });
    if (!pending) return;
    try {
      await api("POST /knowledge/documents/{identifier}/reindex", {
        params: { identifier: document.id },
        signal: pending.controller.signal,
      });
      if (!isCurrentMutation(pending)) return;
      page.reload();
      setNotice(
        t(`Document search index rebuilt using the configured embedding service: “${document.title}”.`, `Der Suchindex für „${document.title}“ wurde mit dem eingerichteten Indexierungsdienst neu erstellt.`),
      );
    } catch (reason) {
      if (isCurrentMutation(pending)) setError(errorMessage(reason));
    } finally {
      finishMutation(pending);
    }
  }

  const pendingLabel =
    mutation?.kind === "upload"
      ? t(`Uploading “${mutation.title}”…`, `„${mutation.title}“ wird hochgeladen…`)
      : mutation?.kind === "delete"
        ? t(`Deleting “${mutation.title}”…`, `„${mutation.title}“ wird gelöscht…`)
        : mutation
          ? t(`Rebuilding the search index for “${mutation.title}”…`, `Der Suchindex für „${mutation.title}“ wird neu erstellt…`)
          : "";

  return (
    <FeatureShell title={t("Your knowledge", "Ihr Wissen")}>
      <div className={styles.workspace}>
        <p className={`intro ${styles.intro}`}>
          {t("Bring your documents into the conversation. Add a source, find a useful passage, or ask Onesa about it in Chat.",
            "Holen Sie Ihre Dokumente ins Gespräch. Fügen Sie eine Quelle hinzu, finden Sie eine passende Stelle oder fragen Sie Onesa im Chat danach.")}
        </p>
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={styles.liveStatus}
        >
          {(pendingLabel || notice) && (
            <p
              className={`${styles.feedback} ${mutation ? styles.pending : styles.success}`}
            >
              {pendingLabel || notice}
            </p>
          )}
        </div>
        {error && (
          <p className={`error ${styles.feedback}`} role="alert">
            {error} {t("Your file selection and search text are kept so you can try again.", "Ihre Dateiauswahl und Ihr Suchtext bleiben erhalten, damit Sie es erneut versuchen können.")}
          </p>
        )}

        <div className={styles.tools}>
          <form
            onSubmit={upload}
            className={styles.panel}
            aria-labelledby="upload-heading"
            aria-busy={mutation?.kind === "upload"}
          >
            <h2 id="upload-heading">{t("Add a document", "Dokument hinzufügen")}</h2>
            <p className={styles.supporting}>
              {t("Choose a text file or a text-based PDF. Scanned pages need selectable text before upload.",
                "Wählen Sie eine Textdatei oder ein textbasiertes PDF. Gescannte Seiten brauchen vor dem Hochladen markierbaren Text.")}
            </p>
            <label className={styles.label} htmlFor="knowledge-upload">
              {t("Document (.txt or .pdf, up to 5 MiB)", "Dokument (.txt oder .pdf, bis 5 MiB)")}
            </label>
            <input
              id="knowledge-upload"
              className={styles.fileInput}
              type="file"
              name="file"
              accept=".txt,.pdf"
              required
              disabled={Boolean(mutation)}
              onChange={() => {
                setError("");
                setNotice("");
              }}
            />
            <button className="send" disabled={Boolean(mutation)}>
              {mutation?.kind === "upload"
                ? t("Uploading document…", "Dokument wird hochgeladen…")
                : t("Upload document", "Dokument hochladen")}
            </button>
          </form>
          <section className={styles.panel} aria-labelledby="search-heading">
            <h2 id="search-heading">{t("Find a passage", "Textstelle finden")}</h2>
            <p className={styles.supporting}>
              {t("Search the documents in your account. Results show the source and its extracted text.",
                "Durchsuchen Sie die Dokumente in Ihrem Konto. Ergebnisse zeigen die Quelle und ihren extrahierten Text.")}
            </p>
            <form
              onSubmit={searchDocuments}
              className={styles.searchForm}
              aria-busy={search.status === "pending"}
            >
              <label className={styles.label} htmlFor="knowledge-query">
                {t("Search your documents", "Ihre Dokumente durchsuchen")}
              </label>
              <input
                id="knowledge-query"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                required
                maxLength={4000}
                placeholder={t("Ask a question or enter a few keywords", "Stellen Sie eine Frage oder geben Sie Stichwörter ein")}
              />
              <button
                disabled={
                  !query.trim() ||
                  search.status === "pending" ||
                  Boolean(mutation)
                }
                className="send"
              >
                {search.status === "pending" ? t("Searching…", "Suche läuft…") : t("Search", "Suchen")}
              </button>
            </form>
            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={`${styles.searchStatus} ${styles.liveStatus}`}
            >
              {search.status === "idle" && (
                <p>{t("Choose a question to search your uploaded sources.", "Wählen Sie eine Frage, um Ihre hochgeladenen Quellen zu durchsuchen.")}</p>
              )}
              {search.status === "pending" && (
                <p>{t(`Searching for “${search.query}”…`, `Suche nach „${search.query}“…`)}</p>
              )}
              {search.status === "cleared" && (
                <p>
                  {t("Previous search results were cleared for the document action. Search again to use the current documents.",
                    "Die bisherigen Suchergebnisse wurden wegen der Dokumentänderung entfernt. Suchen Sie erneut, um die aktuellen Dokumente zu verwenden.")}
                </p>
              )}
              {search.status === "complete" &&
                (search.sources.length ? (
                  <p>
                    {search.sources.length === 1
                      ? t(`1 passage found for “${search.query}”.`, `1 Textstelle für „${search.query}“ gefunden.`)
                      : t(`${search.sources.length} passages found for “${search.query}”.`, `${search.sources.length} Textstellen für „${search.query}“ gefunden.`)}
                  </p>
                ) : (
                  <p>
                    {t(`No passages found for “${search.query}”. Try different words or check that the relevant document has been uploaded.`,
                      `Keine Textstellen für „${search.query}“ gefunden. Versuchen Sie andere Wörter oder prüfen Sie, ob das passende Dokument hochgeladen ist.`)}
                  </p>
                ))}
            </div>
            {search.status === "error" && (
              <p className={`error ${styles.feedback}`} role="alert">
                {t(`Search for “${search.query}” failed.`, `Die Suche nach „${search.query}“ ist fehlgeschlagen.`)} {search.message}{" "}
                {t("Your search text is kept; you can try again.", "Ihr Suchtext bleibt erhalten; Sie können es erneut versuchen.")}
              </p>
            )}
          </section>
        </div>

        {search.status === "complete" && search.sources.length > 0 && (
          <section className={styles.results} aria-labelledby="results-heading">
            <h2 id="results-heading">{t(`Search results for “${search.query}”`, `Suchergebnisse für „${search.query}“`)}</h2>
            {search.sources.map((source) => (
              <article
                className={styles.panel}
                key={`${source.document_id}:${source.chunk}`}
              >
                <h3>
                  {source.title} · {t("excerpt", "Auszug")} {source.chunk + 1}
                </h3>
                <p className={styles.excerpt}>{source.text}</p>
              </article>
            ))}
          </section>
        )}

        <section
          className={styles.documents}
          aria-labelledby="documents-heading"
        >
          <div className={styles.sectionHeading}>
            <h2 ref={documentsHeading} id="documents-heading" tabIndex={-1}>
              {t("Documents", "Dokumente")}
            </h2>
            {!page.loading && !page.error && page.items.length > 0 && (
              <p className={styles.supporting}>
                {t(`${page.items.length} on this page`, `${page.items.length} auf dieser Seite`)}
              </p>
            )}
          </div>
          {(page.loading || page.error || page.cursor || page.nextCursor) && (
            <RecordPageControls page={page} subject="documents" />
          )}
          {page.items.length > 0 && (
            <div className={styles.documentList}>
              {page.items.map((document) => (
                <article className={styles.panel} key={document.id}>
                  <h3>{document.title}</h3>
                  <p className={styles.supporting}>
                    {document.embedding_version.startsWith("lexical:")
                      ? t("Lexical retrieval baseline", "Einfache Stichwortsuche")
                      : t("Configured embedding model", "Eingerichtetes Indexierungsmodell")}
                  </p>
                  <Link
                    className={styles.documentLink}
                    href={`/?document=${document.id}`}
                  >
                    {t("Ask about this document →", "Zu diesem Dokument fragen →")}
                  </Link>
                  <div className={styles.actions}>
                    <button
                      disabled={
                        Boolean(mutation) || previewLoading?.id === document.id
                      }
                      onClick={(event) =>
                        void inspect(document, event.currentTarget)
                      }
                    >
                      {previewLoading?.id === document.id
                        ? t("Loading preview…", "Vorschau wird geladen…")
                        : t("Preview extracted text", "Extrahierten Text ansehen")}
                    </button>
                    <button
                      disabled={Boolean(mutation)}
                      onClick={() => void reindex(document)}
                    >
                      {mutation?.kind === "reindex" &&
                      mutation.id === document.id
                        ? t("Rebuilding search index…", "Suchindex wird neu erstellt…")
                        : t("Rebuild search index", "Suchindex neu erstellen")}
                    </button>
                    <button
                      className={styles.delete}
                      disabled={Boolean(mutation)}
                      onClick={(event) =>
                        void remove(document, event.currentTarget)
                      }
                    >
                      {mutation?.kind === "delete" &&
                      mutation.id === document.id
                        ? t("Deleting document…", "Dokument wird gelöscht…")
                        : t("Delete document", "Dokument löschen")}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
          {!page.loading && !page.error && !page.items.length && (
            <div className={styles.empty}>
              <h3>
                {page.cursor
                  ? t("No documents on this page.", "Keine Dokumente auf dieser Seite.")
                  : t("No documents yet.", "Noch keine Dokumente.")}
              </h3>
              <p>
                {page.cursor
                  ? t("Return to the first page to see your current sources.", "Kehren Sie zur ersten Seite zurück, um Ihre aktuellen Quellen zu sehen.")
                  : t("Start with a useful note, guide or text-based PDF. Once uploaded, you can search its passages and use it in Chat.",
                    "Beginnen Sie mit einer Notiz, einer Anleitung oder einem textbasierten PDF. Danach können Sie es durchsuchen und im Chat verwenden.")}
              </p>
              {!page.cursor && (
                <a className={styles.documentLink} href="#knowledge-upload">
                  {t("Choose your first document", "Erstes Dokument auswählen")}
                </a>
              )}
            </div>
          )}
        </section>

        {(preview || previewLoading || previewError) && (
          <section
            className={styles.panel}
            aria-labelledby="preview-heading"
            aria-busy={Boolean(previewLoading)}
          >
            <h2 id="preview-heading">
              {preview
                ? `${t("Preview", "Vorschau")}: ${preview.title}`
                : previewLoading
                  ? `${t("Preview", "Vorschau")}: ${previewLoading.title}`
                  : t("Document preview", "Dokumentvorschau")}
            </h2>
            {previewLoading && <p role="status">{t("Loading extracted text…", "Extrahierter Text wird geladen…")}</p>}
            {previewError && (
              <p className="error" role="alert">
                {previewError} {t("Close the preview and try again.", "Schließen Sie die Vorschau und versuchen Sie es erneut.")}
              </p>
            )}
            {preview && (
              <>
                <p className={styles.supporting}>
                  {t("Extracted text, showing the first 12,000 characters. This preview does not display the original PDF layout.",
                    "Extrahierter Text, die ersten 12.000 Zeichen. Diese Vorschau zeigt nicht das ursprüngliche PDF-Layout.")}
                </p>
                <p className={styles.excerpt}>{preview.text.slice(0, 12000)}</p>
              </>
            )}
            <div className={styles.actions}>
              <button
                onClick={() => {
                  const trigger = previewTrigger.current;
                  clearPreview();
                  requestAnimationFrame(() => {
                    if (trigger?.isConnected) trigger.focus();
                  });
                }}
              >
                {t("Close preview", "Vorschau schließen")}
              </button>
            </div>
          </section>
        )}
      </div>
    </FeatureShell>
  );
}
