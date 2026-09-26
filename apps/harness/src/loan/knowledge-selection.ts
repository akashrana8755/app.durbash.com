export type KnowledgeCollectionTarget =
  { kind: "none" } | { kind: "collection"; id: string } | { kind: "invalid" };

/** Treat a deep link as a selection request, never as an API path. */
export function knowledgeCollectionTarget(
  params: URLSearchParams,
): KnowledgeCollectionTarget {
  const ids = params.getAll("collection");
  if (ids.length === 0) return { kind: "none" };
  const id = ids[0] ?? "";
  return ids.length === 1 && /^[a-zA-Z0-9_-]{1,200}$/.test(id)
    ? { kind: "collection", id }
    : { kind: "invalid" };
}
export function chooseKnowledgeCollection(
  collections: readonly { id: string }[],
  target: KnowledgeCollectionTarget,
  previous = "",
): string {
  if (target.kind === "invalid") return "";
  if (target.kind === "collection")
    return collections.some((collection) => collection.id === target.id)
      ? target.id
      : "";
  return collections.some((collection) => collection.id === previous)
    ? previous
    : (collections[0]?.id ?? "");
}
