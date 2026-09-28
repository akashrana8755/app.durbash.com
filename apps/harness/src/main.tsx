import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { LoanApp } from "./loan/LoanApp";

// Keep this compile-time gate next to the imports: deployment bundles must not
// include developer screens, styles, or the developer environment token.
const DeveloperApp =
  import.meta.env.VITE_LOAN_DEPLOYMENT === "true"
    ? null
    : lazy(async () => {
        const [{ App }] = await Promise.all([
          import("./App"),
          import("./styles.css"),
        ]);
        return { default: App };
      });
const developerMode =
  DeveloperApp !== null && window.location.pathname.startsWith("/developer");
if (developerMode) {
  document.title = "Durbash Kernel Harness";
} else document.body.classList.add("loan-body");

const root = document.getElementById("root");

if (!root) throw new Error("Harness root element is missing");

createRoot(root).render(
  <StrictMode>
    {developerMode && DeveloperApp ? (
      <Suspense fallback={<p role="status">Loading developer workspace…</p>}>
        <DeveloperApp />
      </Suspense>
    ) : (
      <LoanApp />
    )}
  </StrictMode>,
);
