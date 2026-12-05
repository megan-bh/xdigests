/**
 * Renders a plan feature bullet, turning `[[bracketed]]` phrases into a
 * highlighted chip — used to make the thing a plan is actually selling (the
 * Chrome extension, on Pro) impossible to skim past.
 *
 * The marker lives in the plan config rather than in the card so the emphasis
 * travels with the copy: every surface that prints features shares this
 * component, and none of them need to know which words are special.
 *
 * The chip uses the app's `brand` accent (the landing page's lavender), which
 * is tuned for contrast in both light and dark.
 */
export function FeatureText({ text }: { text: string }) {
  // Odd indices are the bracketed captures.
  const parts = text.split(/\[\[(.+?)\]\]/g);

  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <span
            key={i}
            className="mx-0.5 inline-flex items-center rounded-md bg-brand-soft px-1.5 py-0.5 font-medium text-brand ring-1 ring-inset ring-brand/25"
          >
            {part}
          </span>
        ) : (
          part
        )
      )}
    </>
  );
}
