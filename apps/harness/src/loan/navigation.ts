import { useEffect, useState } from "react";
import type { Page } from "./types";

const pages: readonly Page[] = [
  "Dashboard",
  "Daily work",
  "Inbox",
  "CRM",
  "Campaigns",
  "Funnels",
  "AI Agents",
  "Templates",
  "Library",
  "Database",
  "Profile",
  "Settings",
];
const slug = (page: Page) => page.toLowerCase().replaceAll(" ", "-");

export function loanPageHref(
  page: Page,
  params: Record<string, string> = {},
): string {
  const query = new URLSearchParams(params).toString();
  return `#${slug(page)}${query ? `?${query}` : ""}`;
}

export function readLoanLocation(hash: string): {
  page: Page;
  params: URLSearchParams;
} {
  const value = hash.replace(/^#/, "");
  const separator = value.indexOf("?");
  const path = separator < 0 ? value : value.slice(0, separator);
  return {
    page: pages.find((page) => slug(page) === path) ?? "Dashboard",
    params: new URLSearchParams(
      separator < 0 ? "" : value.slice(separator + 1),
    ),
  };
}

export function useLoanLocation() {
  const [hash, setHash] = useState(() =>
    typeof window === "undefined" ? "" : window.location.hash,
  );
  useEffect(() => {
    const change = () => setHash(window.location.hash);
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  return readLoanLocation(hash);
}
