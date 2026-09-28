import { describe, expect, it } from "vitest";
import {
  chooseKnowledgeCollection,
  knowledgeCollectionTarget,
} from "./knowledge-selection";

const collections = [{ id: "home-loans" }, { id: "agency-policy" }];
describe("linked knowledge collection selection", () => {
  it("opens the explicitly linked collection instead of the first one", () => {
    const target = knowledgeCollectionTarget(
      new URLSearchParams("collection=agency-policy"),
    );
    expect(target).toEqual({ kind: "collection", id: "agency-policy" });
    expect(chooseKnowledgeCollection(collections, target, "home-loans")).toBe(
      "agency-policy",
    );
  });
  it("does not silently substitute a different database for a stale link", () => {
    const target = knowledgeCollectionTarget(
      new URLSearchParams("collection=removed-database"),
    );
    expect(chooseKnowledgeCollection(collections, target, "home-loans")).toBe(
      "",
    );
    expect(chooseKnowledgeCollection([], target)).toBe("");
  });
  it("keeps ordinary database navigation and explicit user selection working", () => {
    const target = knowledgeCollectionTarget(new URLSearchParams());
    expect(chooseKnowledgeCollection(collections, target)).toBe("home-loans");
    expect(
      chooseKnowledgeCollection(collections, target, "agency-policy"),
    ).toBe("agency-policy");
    expect(chooseKnowledgeCollection([], target)).toBe("");
  });
  it.each([
    "collection=",
    "collection=home-loans&collection=agency-policy",
    "collection=..%2Fprivate",
    "collection=%3Cscript%3E",
    "collection=%00",
    `collection=${"a".repeat(201)}`,
  ])("rejects malformed or ambiguous targets: %s", (query) => {
    const target = knowledgeCollectionTarget(new URLSearchParams(query));
    expect(target).toEqual({ kind: "invalid" });
    expect(chooseKnowledgeCollection(collections, target)).toBe("");
  });
  it("accepts UUID collection identifiers and ignores unrelated query parameters", () => {
    const id = "46bc6f9c-a8e8-494c-8aa0-3e7ef5cc0eee";
    expect(
      knowledgeCollectionTarget(
        new URLSearchParams({ collection: id, source: "campaign" }),
      ),
    ).toEqual({ kind: "collection", id });
  });
});
