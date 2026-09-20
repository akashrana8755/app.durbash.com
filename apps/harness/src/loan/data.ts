import { applicationStages, loanProducts, type LoanData } from "./types";

export const LOAN_STORAGE_KEY = "durbash.loan-workspace.v1";

export function createSeedData(): LoanData {
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const people = [
    ["Priya Shah", "Mumbai", "Hindi", "Business enquiries", "Neha Sharma"],
    ["Rohan Mehta", "Pune", "English", "Business enquiries", "Neha Sharma"],
    ["Ananya Rao", "Bengaluru", "English", "Home enquiries", "Arjun Mehta"],
    ["Vikram Sethi", "Delhi", "Hindi", "Business enquiries", "Arjun Mehta"],
    ["Sneha Iyer", "Chennai", "Tamil", "Home enquiries", "Kavya Patel"],
    ["Arjun Kapoor", "Mumbai", "Hindi", "Vehicle enquiries", "Neha Sharma"],
    [
      "Meera Joshi",
      "Ahmedabad",
      "Gujarati",
      "Business enquiries",
      "Kavya Patel",
    ],
    ["Kabir Khan", "Hyderabad", "English", "Personal enquiries", "Arjun Mehta"],
    ["Ishita Das", "Kolkata", "Bengali", "Education enquiries", "Kavya Patel"],
    ["Dev Patel", "Surat", "Gujarati", "Vehicle enquiries", "Neha Sharma"],
    ["Aditi Singh", "Jaipur", "Hindi", "Home enquiries", "Arjun Mehta"],
    ["Rahul Nair", "Kochi", "English", "Business enquiries", "Kavya Patel"],
    ["Nisha Verma", "Lucknow", "Hindi", "Personal enquiries", "Neha Sharma"],
    ["Karan Malhotra", "Delhi", "English", "Home enquiries", "Arjun Mehta"],
    [
      "Pooja Desai",
      "Vadodara",
      "Gujarati",
      "Education enquiries",
      "Kavya Patel",
    ],
    ["Sameer Kulkarni", "Pune", "Marathi", "Business enquiries", "Neha Sharma"],
  ];
  const contacts: LoanData["contacts"] = people.map((p, i) => ({
    id: `contact-${i + 1}`,
    name: p[0]!,
    city: p[1]!,
    language: p[2]!,
    group: p[3]!,
    owner: p[4]!,
    phone: `+91900000${String(i + 1).padStart(4, "0")}`,
    consent: i === 14 ? "Unknown" : i === 15 ? "Opted out" : "Opted in",
  }));
  const products = [2, 2, 0, 2, 0, 3, 2, 1, 4, 3, 0, 5, 1, 0, 4, 2];
  const stages = [2, 1, 3, 2, 4, 5, 6, 1, 2, 6, 4, 3, 0, 5, 0, 7];
  const amounts = [
    2500000, 1200000, 6500000, 1800000, 8000000, 900000, 3500000, 500000,
    1800000, 1200000, 4500000, 9000000, 700000, 5200000, 2200000, 1600000,
  ];
  const applications: LoanData["applications"] = contacts.map((c, i) => ({
    id: `application-${i + 1}`,
    contactId: c.id,
    product: loanProducts[products[i] ?? 0]!,
    amount: amounts[i] ?? 1000000,
    stage: applicationStages[stages[i] ?? 0]!,
    stageEnteredAt: at(-96),
    lender: "Lender not assigned",
    documents: [
      "Identity verification",
      "Income documents",
      "Product-specific documents",
    ].map((name, j) => ({
      name,
      received: (stages[i] ?? 0) > 2 || ((stages[i] ?? 0) === 2 && j === 0),
    })),
  }));
  applications.push({
    id: "application-17",
    contactId: "contact-1",
    product: "Home loan",
    amount: 7500000,
    stage: "New enquiry",
    stageEnteredAt: at(-1),
    lender: "Lender not assigned",
    documents: [
      { name: "Property documents", received: false },
      { name: "Income documents", received: false },
    ],
  });
  const funnels = loanProducts.map((product, i) => ({
    id: `funnel-${i + 1}`,
    name: `${product} journey`,
    product,
    stages: [...applicationStages],
  }));
  const templates: LoanData["templates"] = [
    {
      id: "template-1",
      name: "Application follow-up",
      language: "English",
      category: "Utility",
      status: "Approved",
      body: "Hi {{name}}, would you like help continuing your {{loan_type}} application? Your advisor is here to help. Reply STOP to opt out.",
    },
    {
      id: "template-2",
      name: "Application follow-up · Hindi",
      language: "Hindi",
      category: "Utility",
      status: "Approved",
      body: "नमस्ते {{name}}, क्या आपको अपने {{loan_type}} आवेदन में सहायता चाहिए? हमारे सलाहकार आपकी मदद कर सकते हैं। संदेश बंद करने के लिए STOP लिखें।",
    },
    {
      id: "template-3",
      name: "Welcome to Durbash",
      language: "English",
      category: "Marketing",
      status: "Approved",
      body: "Hi {{name}}, thanks for your interest in {{loan_type}}. When would be a good time to speak with an advisor? Reply STOP to opt out.",
    },
    {
      id: "template-4",
      name: "Document checklist reminder",
      language: "English",
      category: "Utility",
      status: "Draft",
      body: "Hi {{name}}, your application checklist has been updated. Please use your secure applicant portal to review outstanding items.",
    },
  ];
  const documents: LoanData["documents"] = [
    {
      id: "document-1",
      name: "Business loan overview.pdf",
      product: "Business loan",
      purpose: "Customer handout",
      size: "248 KB",
      updatedAt: at(-48),
    },
    {
      id: "document-2",
      name: "Home loan advisor guide.pdf",
      product: "Home loan",
      purpose: "Agent reference",
      size: "520 KB",
      updatedAt: at(-24),
    },
    {
      id: "document-3",
      name: "Agency introduction.pdf",
      product: "All products",
      purpose: "Customer handout",
      size: "180 KB",
      updatedAt: at(-72),
    },
    {
      id: "document-4",
      name: "Business application checklist.pdf",
      product: "Business loan",
      purpose: "Agent reference",
      size: "96 KB",
      updatedAt: at(-12),
    },
  ];
  const campaign = (
    id: number,
    name: string,
    product: (typeof loanProducts)[number],
    ids: number[],
    status: LoanData["campaigns"][number]["status"],
  ): LoanData["campaigns"][number] => ({
    id: `campaign-${id}`,
    name,
    product,
    objective: "Application follow-up",
    status,
    agentId: "agent-1",
    owner: "Neha Sharma",
    audience: `${product.replace(" loan", "")} enquiries`,
    leads: ids.map((n, i) => ({
      contactId: `contact-${n}`,
      applicationId: `application-${n}`,
      delivery:
        status === "Draft"
          ? "Pending"
          : i % 4 === 3
            ? "Failed"
            : i % 3 === 0
              ? "Read"
              : "Delivered",
      replied: status !== "Draft" && i % 4 !== 3,
    })),
    documentIds:
      product === "Business loan"
        ? ["document-1", "document-4"]
        : ["document-3"],
    funnelId: funnels.find((f) => f.product === product)!.id,
    templateId: "template-1",
    schedule: at(status === "Draft" ? 24 : -72),
    createdAt: at(-96),
  });
  return {
    version: 1,
    contacts,
    applications,
    funnels,
    documents,
    templates,
    agents: [
      {
        id: "agent-1",
        name: "Asha",
        role: "Application follow-ups",
        initials: "AS",
        active: true,
        languages: ["English", "Hindi"],
        handoff:
          "Transfer when a customer requests an advisor or needs product-specific advice.",
      },
      {
        id: "agent-2",
        name: "Mira",
        role: "New enquiry assistant",
        initials: "MI",
        active: true,
        languages: ["English", "Hindi", "Tamil"],
        handoff:
          "Transfer product eligibility and lending decisions to the assigned advisor.",
      },
      {
        id: "agent-3",
        name: "Aria",
        role: "Document checklist assistant",
        initials: "AR",
        active: false,
        languages: ["English", "Gujarati"],
        handoff:
          "Transfer questions about private applicant documents to a human advisor.",
      },
    ],
    campaigns: [
      campaign(
        1,
        "Business growth · September",
        "Business loan",
        [1, 2, 4, 7],
        "Active",
      ),
      campaign(
        2,
        "A new place to call home",
        "Home loan",
        [3, 5, 11, 14],
        "Active",
      ),
      campaign(3, "Your next journey", "Vehicle loan", [6, 10], "Completed"),
      campaign(
        4,
        "Education enquiries · October",
        "Education loan",
        [9],
        "Draft",
      ),
    ],
    tasks: [1, 2, 3, 4, 5, 8, 9, 11].map((n, i) => ({
      id: `task-${i + 1}`,
      contactId: `contact-${n}`,
      applicationId: `application-${n}`,
      title: [
        "Reply to the customer's question",
        "Follow up on the application",
        "Review missing documents",
      ][i % 3]!,
      kind: (["Reply needed", "Follow-up", "Documents"] as const)[i % 3]!,
      due: at(i === 0 ? -3 : i < 5 ? i + 1 : 24 + i),
      completed: false,
    })),
    messages: contacts.slice(0, 14).flatMap((contact, i) => {
      const app = applications[i]!;
      const base = i % 4 === 3 ? -50 : -3;
      return [
        {
          id: `message-${i}-1`,
          contactId: contact.id,
          text: `Hi ${contact.name.split(" ")[0]}, thanks for your interest in a ${app.product.toLowerCase()}. Would you like help with the next step? Reply STOP to opt out.`,
          direction: "outbound" as const,
          sender: "Asha · AI assistant",
          at: at(base - 1),
          templateId: "template-1",
        },
        {
          id: `message-${i}-2`,
          contactId: contact.id,
          text: [
            "Yes, please. Which documents should I prepare?",
            "Could an advisor help me with the next steps?",
            "I've reviewed the checklist. What happens next?",
            "I'd like to discuss my application tomorrow.",
          ][i % 4]!,
          direction: "inbound" as const,
          sender: contact.name,
          at: at(base),
        },
        ...(i === 0
          ? [
              {
                id: "message-priya-3",
                contactId: contact.id,
                text: "I can help with the checklist. Please use the secure applicant portal for private documents. Neha can answer your application questions.",
                direction: "outbound" as const,
                sender: "Asha · AI assistant",
                at: at(-2.8),
              },
              {
                id: "message-priya-4",
                contactId: contact.id,
                text: "Thank you. I'd like to speak with Neha before I continue.",
                direction: "inbound" as const,
                sender: contact.name,
                at: at(-2),
              },
            ]
          : []),
      ];
    }),
  };
}

export function loadLoanData(): LoanData {
  try {
    const raw = localStorage.getItem(LOAN_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LoanData>;
      const keys = [
        "contacts",
        "applications",
        "campaigns",
        "agents",
        "templates",
        "documents",
        "funnels",
        "tasks",
        "messages",
      ] as const;
      if (
        parsed.version === 1 &&
        keys.every((key) => Array.isArray(parsed[key]))
      )
        return parsed as LoanData;
    }
  } catch {
    /* Start a fresh demo if this browser has unavailable or invalid storage. */
  }
  return createSeedData();
}

export function saveLoanData(data: LoanData): boolean {
  try {
    localStorage.setItem(LOAN_STORAGE_KEY, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}
