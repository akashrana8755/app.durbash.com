import { describe, expect, it } from "vitest";
import { hasConflictingLoanTopic } from "./topic.js";

describe("document topic clarification", () => {
  it.each([
    ["For my personal loan", "Home loan"],
    ["यह पर्सनल लोन के लिए है", "Home loan"],
    ["This is for the previous loan", "Home loan"],
    ["मेरे दूसरे लोन का दस्तावेज", "Home loan"],
    ["Please use this for my car loan and home loan", "Home loan"],
    ["For my home loan", "Other"],
    ["Loan against property documents", "Personal loan"],
  ])("requires clarification for %s under %s", (text, product) =>
    expect(hasConflictingLoanTopic(text, product)).toBe(true),
  );
  it.each([
    ["Here is my salary slip", "Home loan"],
    ["मेरी सैलरी स्लिप", "Personal loan"],
    ["Housing loan documents", "Home loan"],
    ["गृह लोन के कागज़", "Home loan"],
    ["Vehicle loan details", "Car loan"],
    ["My previous salary slip", "Home loan"],
    ["I work in education", "Personal loan"],
  ])("retains the admitted scope for %s", (text, product) =>
    expect(hasConflictingLoanTopic(text, product)).toBe(false),
  );
});
