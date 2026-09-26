const products: readonly { id: string; pattern: RegExp }[] = [
  {
    id: "home",
    pattern:
      /\b(?:home|housing|house)\s+loans?\b|(?:होम|गृह|हाउसिंग)\s*(?:लोन|ऋण)|(?:घर|मकान)\s*(?:के\s*लिए\s*)?(?:लोन|ऋण)/iu,
  },
  {
    id: "personal",
    pattern: /\bpersonal\s+loans?\b|(?:पर्सनल|व्यक्तिगत)\s*(?:लोन|ऋण)/iu,
  },
  {
    id: "business",
    pattern:
      /\b(?:business|msme)\s+loans?\b|(?:बिजनेस|व्यवसाय|व्यावसायिक|कारोबार)\s*(?:लोन|ऋण)/iu,
  },
  {
    id: "vehicle",
    pattern:
      /\b(?:vehicle|car|auto|two[- ]?wheeler)\s+loans?\b|(?:वाहन|कार|गाड़ी|ऑटो)\s*(?:लोन|ऋण)/iu,
  },
  {
    id: "education",
    pattern:
      /\b(?:education|student|study)\s+loans?\b|(?:एजुकेशन|शिक्षा|पढ़ाई)\s*(?:लोन|ऋण)/iu,
  },
  {
    id: "gold",
    pattern: /\bgold\s+loans?\b|(?:गोल्ड|स्वर्ण|सोना)\s*(?:लोन|ऋण)/iu,
  },
  {
    id: "property",
    pattern:
      /\bloans?\s+against\s+property\b|\bmortgage\s+loans?\b|(?:संपत्ति|प्रॉपर्टी)\s*(?:के\s*बदले|पर)\s*(?:लोन|ऋण)/iu,
  },
];

/** A conservative clarification signal, never a target campaign resolver. */
export function hasConflictingLoanTopic(
  text: string,
  activeProduct: string,
): boolean {
  const normalized = text.normalize("NFKC").slice(0, 4096);
  if (
    /\b(?:previous|earlier|old|other|another|different)\s+(?:\w+\s+)?(?:loan|application)\b|(?:पिछल[ेीा]|पुरान[ेीा]|दूसर[ेीा]|अन्य)\s*(?:लोन|ऋण|आवेदन)/iu.test(
      normalized,
    )
  )
    return true;
  const active = products.find((product) =>
    product.pattern.test(activeProduct.normalize("NFKC")),
  );
  const mentioned = products.filter((product) =>
    product.pattern.test(normalized),
  );
  if (!mentioned.length) return false;
  // An unknown active product cannot safely be equated to the named product.
  return !active || mentioned.some((product) => product.id !== active.id);
}
