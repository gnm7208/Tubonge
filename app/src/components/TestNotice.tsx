/** Shown on every page while the listed therapists are samples. Remove it, and the robots tag in index.html, at launch. */
export function TestNotice() {
  return (
    <div role="note" className="border-b border-[#141413]/15 bg-[#f6d9a8] text-[#141413]">
      <p className="mx-auto max-w-6xl px-5 py-2.5 text-sm">
        <strong className="font-heading font-semibold">Test version.</strong> The therapists shown here are samples. Please
        don't book, pay or enter personal details. In a crisis, call the Kenya Red Cross line{" "}
        <a href="tel:1199" className="font-semibold underline">1199</a> (toll-free).
      </p>
    </div>
  );
}
