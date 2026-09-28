import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KnowledgePage } from "./KnowledgePage";

afterEach(() => vi.unstubAllGlobals());
describe("knowledge page deep-link entry", () => {
  it("renders standalone without a browser or workspace provider", () => {
    const html = renderToStaticMarkup(
      createElement(KnowledgePage, { onOpenLibrary: vi.fn() }),
    );
    expect(html).toContain("Knowledge database");
    expect(html).toContain("Your source of trusted answers");
  });
  it("does not load a persisted server token when opening a collection in demo mode", () => {
    vi.stubGlobal("window", {
      location: { hash: "#database?collection=home-loans" },
    });
    const getItem = vi.fn().mockReturnValue("private-server-token");
    vi.stubGlobal("sessionStorage", { getItem });
    const html = renderToStaticMarkup(
      createElement(KnowledgePage, { onOpenLibrary: vi.fn(), mode: "demo" }),
    );
    expect(html).toContain("Connect to open this database");
    expect(html).toContain(
      "Knowledge collections are stored in a connected workspace",
    );
    expect(getItem).not.toHaveBeenCalled();
    expect(html).not.toContain("private-server-token");
  });
  it("shows loading on a connected linked collection before any collection is selected", () => {
    vi.stubGlobal("window", {
      location: { hash: "#database?collection=home-loans" },
    });
    vi.stubGlobal("sessionStorage", {
      getItem: vi.fn().mockReturnValue("test-token"),
    });
    const html = renderToStaticMarkup(
      createElement(KnowledgePage, { onOpenLibrary: vi.fn(), mode: "server" }),
    );
    expect(html).toContain("Loading your knowledge");
    expect(html).not.toContain("Linked database unavailable");
    expect(html).not.toContain("Start with a collection");
  });
});
