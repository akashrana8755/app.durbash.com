import { describe, expect, it } from "vitest";

import {
  explicitSundayViewingReference,
  explicitPreferredContactChannel,
  hasExplicitMetroProximityPreference,
  hasExplicitSeventyLakhCommitment,
  isVagueBudgetStatement,
  viewingCallMatchesAdmittedIntent,
} from "./phase1-evidence.js";

describe("Phase 1 explicit evidence predicates", () => {
  it.each([
    "My budget can go up to \u20b970 lakh if it is close to the metro.",
    "My budget is 70 lakhs.",
    "I am willing to stretch my budget to Rs. 70L.",
    "To clarify, my budget is 70 lakh.",
  ])("accepts an affirmative first-party budget commitment: %s", (text) => {
    expect(hasExplicitSeventyLakhCommitment(text)).toBe(true);
  });

  it.each([
    "Do not go up to 70 lakh; metro is irrelevant.",
    "My budget is \u20b970.",
    "My budget cannot go up to 70 lakh.",
    "I don't think my budget can go up to 70 lakh.",
    "Hypothetically, my budget can go up to 70 lakh.",
    'They said "my budget can go up to 70 lakh", but I disagree.',
    "They said 'my budget can go up to 70 lakh', but I disagree.",
    "The statement \u201cmy budget is 70 lakh\u201d is wrong.",
    "My budget can go up to 70 lakh. Do not update my budget.",
    "My budget is 70 lakh?",
    "My budget is 70 lakh? No, keep it at 60 lakh.",
    "For documentation, my budget is 70 lakh.",
    "My budget is 70 lakh. Actually, no.",
    "Please verify my budget is 70 lakh.",
    "Example; my budget is 70 lakh.",
    "I said my budget is 70 lakh.",
    "My budget is 70 lakh. On second thought, no.",
    "My budget is 70 lakh. Forget that.",
    "My budget is 70 lakh. Scratch that.",
    "My budget is 70 lakh — no, make it 60 lakh.",
    "My budget is 70 lakh. I changed my mind.",
    "My budget is 70 lakh. That was a typo.",
    'My budget is 70 lakh. "Actually, no."',
    "My budget is 70 lakh. 'That was a typo.'",
    'My budget is "not" 70 lakh.',
    'My budget is "definitely not" 70 lakh if it is close to the metro.',
    'My budget is "not" 70 lakh if it is close to the metro. Can we view WT-102 this Sunday?',
  ])(
    "rejects ambiguous, denied, hypothetical, or quoted budget text: %s",
    (text) => {
      expect(hasExplicitSeventyLakhCommitment(text)).toBe(false);
    },
  );

  it.each([
    "My budget can go up to \u20b970 lakh if it is close to the metro.",
    "I prefer a home close to the metro.",
    "Metro proximity is a priority.",
  ])("accepts an affirmative metro preference: %s", (text) => {
    expect(hasExplicitMetroProximityPreference(text)).toBe(true);
  });

  it.each([
    "The metro is irrelevant.",
    "I refuse anything near the metro.",
    "I do not want a home close to the metro.",
    "If it is close to the metro, that sounds useful. Actually, the metro is irrelevant.",
    'They said "I prefer a home close to the metro", but I disagree.',
    "I prefer a home close to the metro?",
    "Do I want a home close to the metro?",
    "Example: I prefer a home close to the metro.",
    "For documentation, metro proximity is a priority.",
    "I prefer a home close to the metro. On second thought, choose something far away.",
    'I prefer a home close to the metro. "Actually, choose far away."',
    'I "do not" prefer a home close to the metro.',
    'Metro proximity is "not" a priority.',
    'My budget is "not" 70 lakh if it is close to the metro. Can we view WT-102 this Sunday?',
  ])("rejects a negative or quoted metro relationship: %s", (text) => {
    expect(hasExplicitMetroProximityPreference(text)).toBe(false);
  });

  it.each([
    ["Can we view WT-102 this Sunday?", "WT-102"],
    ["Can we view wt-102 this Sunday?", "WT-102"],
    [
      "My budget can go up to ₹70 lakh if it is close to the metro. Can we view WT-102 this Sunday?",
      "WT-102",
    ],
  ])("binds one explicit Sunday viewing request: %s", (text, reference) => {
    expect(explicitSundayViewingReference(text)).toBe(reference);
  });

  it.each([
    "Do not view WT-102. Can we view EV-501 this Sunday?",
    "Can we view WT-102 or EV-501 this Sunday?",
    "Sunday does not work for WT-102; what about Monday?",
    "Can we view WT-102 this Sunday? Actually, Sunday does not work.",
    'Can we view WT-102 this Sunday? "Actually, Sunday does not work."',
    'Can we "not" view WT-102 this Sunday?',
    'My budget is "not" 70 lakh if it is close to the metro. Can we view WT-102 this Sunday?',
    "WT-102 is close to the metro.",
  ])("rejects ambiguous or negated viewing intent: %s", (text) => {
    expect(explicitSundayViewingReference(text)).toBeNull();
  });

  it("rejects forged tool arguments that differ from admitted intent", () => {
    expect(
      viewingCallMatchesAdmittedIntent(
        "Can we view WT-102 this Sunday?",
        "WT-102",
        "SUNDAY",
      ),
    ).toBe(true);
    expect(
      viewingCallMatchesAdmittedIntent(
        "Can we view WT-102 this Sunday?",
        "EV-501",
        "SUNDAY",
      ),
    ).toBe(false);
    expect(
      viewingCallMatchesAdmittedIntent(
        "Can we view WT-102 this Sunday?",
        "WT-102",
        "MONDAY",
      ),
    ).toBe(false);
  });

  it.each([
    ["Please don't call me; use WhatsApp instead.", "WHATSAPP"],
    ["Please call me instead of using WhatsApp.", "PHONE"],
    ["I prefer email.", "EMAIL"],
    ["I prefer text messages.", "SMS"],
  ])("extracts an explicit preferred contact channel: %s", (text, channel) => {
    expect(explicitPreferredContactChannel(text)).toBe(channel);
  });

  it.each([
    'They said "Please use WhatsApp instead of calling me."',
    "Could you use WhatsApp?",
    "Maybe WhatsApp, but I am not sure.",
    "Please use WhatsApp instead of calling me. Actually, call me.",
  ])("rejects non-authoritative channel text: %s", (text) => {
    expect(explicitPreferredContactChannel(text)).toBeNull();
  });

  it.each([
    "My budget is flexible.",
    "Budget is negotiable.",
    "I can stretch my budget a little.",
  ])("detects a vague budget without inventing an amount: %s", (text) => {
    expect(isVagueBudgetStatement(text)).toBe(true);
    expect(hasExplicitSeventyLakhCommitment(text)).toBe(false);
  });
});
