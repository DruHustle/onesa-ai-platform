/**
 * Onesa product lockup (owner standard, 11 Dec 2026): the product's existing mark,
 * "onesa", then the small product name on the same baseline. The whole lockup has
 * one accessible name; its parts are presentational.
 */
export default function OnesaLockup() {
  return (
    <span className="onesa-lockup" role="img" aria-label="Onesa AI Platform">
      {/* The approved AI Platform mark (identity icons v1); a plain image keeps it static. */}
      <img className="onesa-lockup-mark" src="/brand/icons/v1/onesa-ai.svg" alt="" width={32} height={32} aria-hidden="true" />
      <span className="onesa-lockup-text" aria-hidden="true">
        <span className="onesa-lockup-word">onesa</span>
        <span className="onesa-lockup-product">ai platform</span>
      </span>
    </span>
  );
}
