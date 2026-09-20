import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LoanApp } from "./loan/LoanApp";

const developerMode = window.location.pathname.startsWith("/developer");
if (developerMode) {
  document.title = "Durbash Kernel Harness";
  void import("./styles.css");
} else document.body.classList.add("loan-body");

const root = document.getElementById("root");

if (!root) throw new Error("Harness root element is missing");

createRoot(root).render(
  <StrictMode>{developerMode ? <App /> : <LoanApp />}</StrictMode>,
);
