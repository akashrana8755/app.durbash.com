import { useStaff, LeadAssignmentPicker } from "./Staff";
import { useConversationHistory, useHistoryMode } from "./ConversationHistory";
import { useState, type FormEvent, type ReactNode } from "react";
import { ApplicationLifecycle } from "./ApplicationLifecycle";
import { LeadAttachments } from "./LeadAttachments";
import { normalizeIndianPhone } from "./campaigns-utils";
import {
  advisorDetailFields,
  financialDetailFields,
  generalDetailFields,
  parseApplicationDetails,
  productDetailFields,
  type DetailField,
} from "./crm-details";
import {
  formatINR,
  type ApplicationDetails,
  type Contact,
  type LoanApplication,
  type LoanProduct,
  type WorkspacePageProps,
} from "./types";
import { Avatar, Badge, EmptyState, Icon } from "./ui";
import "./CustomerProfile.css";

const tabs = [
  "Overview",
  "Applications",
  "Documents",
  "WhatsApp history",
] as const;
type ProfileTab = (typeof tabs)[number];
const text = (fields: FormData, name: string) => {
  const value = fields.get(name);
  return typeof value === "string" ? value.trim() : "";
};
const provided = (value: string | number | undefined) =>
  value === undefined || value === "" ? "Not provided" : value;
const amountLabel = (amount: number) =>
  amount > 0 ? formatINR(amount) : "Amount not provided";
const dateLabel = (date: string) =>
  Number.isNaN(Date.parse(date))
    ? "Date not provided"
    : new Date(date).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

function FieldInputs({
  fields,
  details,
}: {
  fields: DetailField[];
  details?: ApplicationDetails;
}) {
  return (
    <div className="ln-form-grid">
      {fields.map((field) => (
        <label
          className={`ln-field ${field.type === "textarea" ? "cp-wide-field" : ""}`}
          key={field.key}
        >
          {field.label}
          {field.type === "textarea" ? (
            <textarea
              name={field.key}
              rows={3}
              maxLength={4000}
              defaultValue={details?.[field.key] ?? ""}
              placeholder="Not provided"
            />
          ) : field.type === "select" ? (
            <select name={field.key} defaultValue={details?.[field.key] ?? ""}>
              <option value="">Not provided</option>
              {field.options?.map((option) => (
                <option key={option}>{option}</option>
              ))}
            </select>
          ) : (
            <input
              name={field.key}
              type={field.type ?? "text"}
              defaultValue={details?.[field.key] ?? ""}
              min={field.type === "number" ? (field.min ?? 0) : undefined}
              max={field.max}
              step={field.whole ? 1 : "any"}
              maxLength={300}
              placeholder="Not provided"
            />
          )}
        </label>
      ))}
    </div>
  );
}

export function ApplicationExtraFields({
  product,
  details,
  open = false,
}: {
  product: LoanProduct;
  details?: ApplicationDetails;
  open?: boolean;
}) {
  const sections = [
    { title: "Loan details", fields: generalDetailFields },
    { title: "Financial details", fields: financialDetailFields },
    { title: `${product} details`, fields: productDetailFields[product] },
    { title: "Advisor notes", fields: advisorDetailFields },
  ].filter((section) => section.fields.length);
  return (
    <div className="cp-extra-fields">
      {sections.map((section) => (
        <details
          className="cp-field-section"
          open={open || undefined}
          key={section.title}
        >
          <summary>
            {section.title}
            <span>Optional</span>
            <Icon name="chevron-down" size={16} />
          </summary>
          <FieldInputs fields={section.fields} details={details} />
        </details>
      ))}
    </div>
  );
}

function DetailList({ values }: { values: [string, ReactNode][] }) {
  return (
    <dl className="cp-detail-list">
      {values.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={value === "Not provided" ? "cp-missing" : ""}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ApplicationDetailsView({
  application,
}: {
  application: LoanApplication;
}) {
  const sections = [
    { title: "Loan details", fields: generalDetailFields },
    { title: "Financial details", fields: financialDetailFields },
    {
      title: `${application.product} details`,
      fields: productDetailFields[application.product],
    },
    { title: "Advisor notes", fields: advisorDetailFields },
  ].filter((section) => section.fields.length);
  return (
    <div className="cp-information-sections">
      {sections.map((section) => (
        <details className="cp-field-section" key={section.title} open>
          <summary>
            {section.title}
            <Icon name="chevron-down" size={16} />
          </summary>
          <DetailList
            values={section.fields.map((field) => {
              const value = application.details?.[field.key];
              return [
                field.label,
                value === undefined || value === ""
                  ? "Not provided"
                  : field.currency && typeof value === "number"
                    ? formatINR(value)
                    : field.unit
                      ? `${value} ${field.unit}`
                      : value,
              ];
            })}
          />
        </details>
      ))}
    </div>
  );
}

function CustomerDetails({
  contact,
  data,
  onChange,
  onSaved,
}: { contact: Contact; onSaved: (notice: string) => void } & Pick<
  WorkspacePageProps,
  "data" | "onChange"
>) {
  const staff = useStaff();
  const advisor = staff?.session.user.role === "ADVISOR";
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = text(fields, "name");
    const phone = normalizeIndianPhone(text(fields, "phone"));
    if (!name || !phone) {
      setError("Enter the customer’s name and a valid Indian mobile number.");
      return;
    }
    if (
      data.contacts.some(
        (item) =>
          item.id !== contact.id && normalizeIndianPhone(item.phone) === phone,
      )
    ) {
      setError("Another customer already uses this mobile number.");
      return;
    }
    const patch: Partial<Contact> = {
      name,
      phone: advisor ? contact.phone : phone,
      email: text(fields, "email"),
      city: text(fields, "city"),
      state: text(fields, "state"),
      language: text(fields, "language"),
      occupation: text(fields, "occupation"),
      employer: text(fields, "employer"),
      group: advisor ? contact.group : text(fields, "group"),
      owner: staff ? contact.owner : text(fields, "owner"),
      consent: advisor
        ? contact.consent
        : (text(fields, "consent") as Contact["consent"]),
    };
    onChange((current) => ({
      ...current,
      contacts: current.contacts.map((item) =>
        item.id === contact.id ? { ...item, ...patch } : item,
      ),
    }));
    setEditing(false);
    setError("");
    onSaved("Customer details saved for all their leads.");
  };
  return (
    <section className="ln-panel cp-panel">
      <div className="cp-section-heading">
        <div>
          <h2>Customer details</h2>
          <p>Shared across every lead.</p>
        </div>
        {!editing && (
          <button
            className="ln-button-secondary"
            onClick={() => setEditing(true)}
          >
            <Icon name="edit" size={15} /> Edit customer details
          </button>
        )}
      </div>
      {editing ? (
        <form aria-label="Customer details" onSubmit={save}>
          <div className="ln-form-grid">
            <label className="ln-field">
              Full name
              <input
                name="name"
                required
                maxLength={120}
                defaultValue={contact.name}
                autoFocus
              />
            </label>
            <label className="ln-field">
              WhatsApp mobile number
              <input
                name="phone"
                readOnly={advisor}
                required
                type="tel"
                defaultValue={contact.phone}
              />
            </label>
            <label className="ln-field">
              Email
              <input
                name="email"
                type="email"
                maxLength={254}
                defaultValue={contact.email ?? ""}
                placeholder="Not provided"
              />
            </label>
            <label className="ln-field">
              City
              <input
                name="city"
                maxLength={120}
                defaultValue={contact.city}
                placeholder="Not provided"
              />
            </label>
            <label className="ln-field">
              State
              <input
                name="state"
                maxLength={120}
                defaultValue={contact.state ?? ""}
                placeholder="Not provided"
              />
            </label>
            <label className="ln-field">
              Preferred language
              <input
                name="language"
                list="cp-language-options"
                maxLength={80}
                defaultValue={contact.language}
                placeholder="Not provided"
              />
              <datalist id="cp-language-options">
                {[
                  "Hindi",
                  "English",
                  "Marathi",
                  "Gujarati",
                  "Tamil",
                  "Telugu",
                  "Kannada",
                  "Malayalam",
                  "Bengali",
                  "Punjabi",
                ].map((language) => (
                  <option key={language}>{language}</option>
                ))}
              </datalist>
            </label>
            <label className="ln-field">
              Occupation
              <input
                name="occupation"
                maxLength={120}
                defaultValue={contact.occupation ?? ""}
                placeholder="Not provided"
              />
            </label>
            <label className="ln-field">
              Employer or business name
              <input
                name="employer"
                maxLength={200}
                defaultValue={contact.employer ?? ""}
                placeholder="Not provided"
              />
            </label>
            <label className="ln-field">
              Customer group
              <input
                name="group"
                readOnly={advisor}
                list="cp-group-options"
                maxLength={120}
                defaultValue={contact.group}
                placeholder="Not provided"
              />
              <datalist id="cp-group-options">
                {[
                  ...new Set(
                    data.contacts.map((item) => item.group).filter(Boolean),
                  ),
                ].map((group) => (
                  <option key={group}>{group}</option>
                ))}
              </datalist>
            </label>
            {!staff && (
              <label className="ln-field">
                Assigned advisor
                <input
                  name="owner"
                  list="cp-owner-options"
                  maxLength={120}
                  defaultValue={contact.owner}
                  placeholder="Not provided"
                />
                <datalist id="cp-owner-options">
                  {[
                    ...new Set(
                      data.contacts.map((item) => item.owner).filter(Boolean),
                    ),
                  ].map((owner) => (
                    <option key={owner}>{owner}</option>
                  ))}
                </datalist>
              </label>
            )}
            <label className="ln-field">
              WhatsApp consent
              <select
                name="consent"
                defaultValue={contact.consent}
                disabled={advisor}
              >
                <option>Unknown</option>
                <option>Opted in</option>
                <option>Opted out</option>
              </select>
              <small>
                Record “Opted in” only with the customer’s permission.
              </small>
            </label>
          </div>
          {error && (
            <p className="op-form-error" role="alert">
              {error}
            </p>
          )}
          <div className="cp-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => {
                setEditing(false);
                setError("");
              }}
            >
              Cancel
            </button>
            <button className="ln-button ln-button-primary" type="submit">
              Save customer details
            </button>
          </div>
        </form>
      ) : (
        <DetailList
          values={[
            ["Full name", contact.name],
            ["WhatsApp mobile number", contact.phone],
            ["Email", provided(contact.email)],
            ["City", provided(contact.city)],
            ["State", provided(contact.state)],
            ["Preferred language", provided(contact.language)],
            ["Occupation", provided(contact.occupation)],
            ["Employer or business name", provided(contact.employer)],
            ["Customer group", provided(contact.group)],
            ...(!staff
              ? [
                  ["Assigned advisor", provided(contact.owner)] as [
                    string,
                    ReactNode,
                  ],
                ]
              : []),
            ["WhatsApp consent", contact.consent],
          ]}
        />
      )}
    </section>
  );
}

function ApplicationEditor({
  application,
  onChange,
  onSaved,
}: { application: LoanApplication; onSaved: (notice: string) => void } & Pick<
  WorkspacePageProps,
  "onChange"
>) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    try {
      const rawAmount = text(fields, "amount");
      const amount = Number(rawAmount);
      if (!Number.isFinite(amount) || (rawAmount !== "" && amount <= 0))
        throw new Error("Enter a valid requested amount, or leave it blank.");
      const details = parseApplicationDetails(fields);
      const lender = text(fields, "lender");
      onChange((current) => ({
        ...current,
        applications: current.applications.map((item) =>
          item.id === application.id
            ? { ...item, amount, lender, details }
            : item,
        ),
      }));
      setEditing(false);
      setError("");
      onSaved(`${application.product} details saved.`);
    } catch (issue) {
      setError(
        issue instanceof Error
          ? issue.message
          : "Check the lead details and try again.",
      );
    }
  };
  return (
    <section className="ln-panel cp-panel">
      <div className="cp-section-heading">
        <div>
          <h2>Lead details</h2>
          <p>Information for this {application.product.toLowerCase()} only.</p>
        </div>
        {!editing && (
          <button
            className="ln-button-secondary"
            onClick={() => setEditing(true)}
          >
            <Icon name="edit" size={15} /> Edit lead details
          </button>
        )}
      </div>
      {editing ? (
        <form aria-label="Lead details" onSubmit={save}>
          <div className="ln-form-grid">
            <label className="ln-field">
              Requested amount (₹)
              <input
                name="amount"
                type="number"
                min={1}
                step="any"
                defaultValue={application.amount || ""}
                placeholder="Not provided"
                autoFocus
              />
            </label>
            <label className="ln-field">
              Lender
              <input
                name="lender"
                maxLength={200}
                defaultValue={
                  application.lender === "Not assigned"
                    ? ""
                    : application.lender
                }
                placeholder="Not provided"
              />
            </label>
          </div>
          <ApplicationExtraFields
            product={application.product}
            details={application.details}
            open
          />
          {error && (
            <p className="op-form-error" role="alert">
              {error}
            </p>
          )}
          <div className="cp-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => {
                setEditing(false);
                setError("");
              }}
            >
              Cancel
            </button>
            <button type="submit" className="ln-button ln-button-primary">
              Save lead details
            </button>
          </div>
        </form>
      ) : (
        <>
          <DetailList
            values={[
              [
                "Requested amount",
                application.amount > 0
                  ? formatINR(application.amount)
                  : "Not provided",
              ],
              [
                "Lender",
                provided(
                  application.lender === "Not assigned"
                    ? ""
                    : application.lender,
                ),
              ],
            ]}
          />
          <ApplicationDetailsView application={application} />
        </>
      )}
    </section>
  );
}

function ApplicationDocuments({
  application,
  onChange,
  onSaved,
}: { application: LoanApplication; onSaved: (notice: string) => void } & Pick<
  WorkspacePageProps,
  "onChange"
>) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(
    application.documents.map((item) => ({ ...item })),
  );
  const [documentName, setDocumentName] = useState("");
  const [error, setError] = useState("");
  const addDocument = () => {
    const name = documentName.trim();
    if (!name) {
      setError("Enter a document name.");
      return;
    }
    if (draft.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      setError("This document is already on the checklist.");
      return;
    }
    setDraft((current) => [
      ...current,
      { name, received: false, verified: false },
    ]);
    setDocumentName("");
    setError("");
  };
  return (
    <section className="ln-panel cp-panel">
      <div className="cp-section-heading">
        <div>
          <h2>Document checklist</h2>
          <p>Track collection and verification for this lead.</p>
        </div>
        {!editing && (
          <button
            className="ln-button-secondary"
            onClick={() => {
              setDraft(application.documents.map((item) => ({ ...item })));
              setEditing(true);
            }}
          >
            <Icon name="edit" size={15} /> Edit documents
          </button>
        )}
      </div>
      {editing ? (
        <form
          aria-label="Lead documents"
          onSubmit={(event) => {
            event.preventDefault();
            if (documentName.trim()) {
              setError(
                "Add the document to the checklist before saving, or clear its name.",
              );
              return;
            }
            onChange((current) => ({
              ...current,
              applications: current.applications.map((item) =>
                item.id === application.id
                  ? {
                      ...item,
                      documents: draft.map((doc) => ({
                        ...doc,
                        verified: doc.received && Boolean(doc.verified),
                      })),
                    }
                  : item,
              ),
            }));
            setEditing(false);
            setError("");
            onSaved("Document checklist saved.");
          }}
        >
          <div className="cp-document-list">
            {draft.map((document, index) => (
              <div
                className="cp-document-row"
                key={`${index}-${document.name}`}
              >
                <span className="cp-document-name">
                  <Icon name="file" size={17} />
                  {document.name}
                </span>
                <label>
                  <input
                    type="checkbox"
                    checked={document.received}
                    onChange={(event) =>
                      setDraft((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index
                            ? {
                                ...item,
                                received: event.target.checked,
                                verified: event.target.checked && item.verified,
                              }
                            : item,
                        ),
                      )
                    }
                  />
                  Received<span className="op-sr-only"> {document.name}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(document.verified)}
                    disabled={!document.received}
                    onChange={(event) =>
                      setDraft((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, verified: event.target.checked }
                            : item,
                        ),
                      )
                    }
                  />
                  Verified<span className="op-sr-only"> {document.name}</span>
                </label>
                <button
                  className="ln-icon-button"
                  type="button"
                  aria-label={`Remove ${document.name}`}
                  onClick={() =>
                    setDraft((current) =>
                      current.filter((_, itemIndex) => itemIndex !== index),
                    )
                  }
                >
                  <Icon name="x" size={16} />
                </button>
              </div>
            ))}
          </div>
          <div className="cp-add-document">
            <label className="ln-field">
              Document name
              <input
                maxLength={120}
                value={documentName}
                onChange={(event) => setDocumentName(event.target.value)}
                placeholder="e.g. Bank statement"
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addDocument();
                  }
                }}
              />
            </label>
            <button
              className="ln-button-secondary"
              type="button"
              onClick={addDocument}
            >
              <Icon name="plus" size={15} />
              Add document
            </button>
          </div>
          <p className="ln-help-text">
            This checklist records document status. Files are not uploaded here.
          </p>
          {error && (
            <p className="op-form-error" role="alert">
              {error}
            </p>
          )}
          <div className="cp-form-actions">
            <button
              className="ln-button-secondary"
              type="button"
              onClick={() => {
                setEditing(false);
                setDocumentName("");
                setError("");
              }}
            >
              Cancel
            </button>
            <button className="ln-button ln-button-primary" type="submit">
              Save documents
            </button>
          </div>
        </form>
      ) : application.documents.length ? (
        <div className="cp-document-list">
          {application.documents.map((document, index) => (
            <div className="cp-document-row" key={`${index}-${document.name}`}>
              <span className="cp-document-name">
                <Icon name="file" size={18} />
                {document.name}
              </span>
              <Badge
                tone={
                  document.received && document.verified
                    ? "green"
                    : document.received
                      ? "blue"
                      : "orange"
                }
              >
                {document.received && document.verified
                  ? "Verified"
                  : document.received
                    ? "Received · not verified"
                    : "Pending"}
              </Badge>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="No documents listed"
          description="Add the documents required for this lead when you know what is needed."
        />
      )}
    </section>
  );
}

export function CustomerProfile({
  data,
  onChange,
  onOpenContact,
  contactId,
  initialApplicationId,
  initialTab = "Overview",
  onClose,
}: WorkspacePageProps & {
  contactId: string;
  initialApplicationId?: string;
  initialTab?: "Overview" | "Applications";
  onClose: () => void;
}) {
  const staff = useStaff();
  const [tab, setTab] = useState<ProfileTab>(initialTab);
  const [applicationId, setApplicationId] = useState(
    initialApplicationId ?? "",
  );
  const [notice, setNotice] = useState("");
  const contact = data.contacts.find((item) => item.id === contactId);
  if (!contact)
    return (
      <EmptyState
        title="Customer not found"
        description="Return to CRM to choose another customer."
        action={
          <button className="ln-button-secondary" onClick={onClose}>
            Back to CRM
          </button>
        }
      />
    );
  const applications = data.applications.filter(
    (item) => item.contactId === contactId,
  );
  const application =
    applications.find((item) => item.id === applicationId) ?? applications[0];
  const campaigns = application
    ? data.campaigns.filter((campaign) =>
        campaign.leads.some((lead) => lead.applicationId === application.id),
      )
    : [];
  const campaignNames = campaigns.map((campaign) => campaign.name).join(", ");
  const funnelNames = [
    ...new Set(
      campaigns.map(
        (campaign) =>
          data.funnels.find((funnel) => funnel.id === campaign.funnelId)
            ?.name ?? "Funnel unavailable",
      ),
    ),
  ].join(", ");
  const closedCount = applications.filter((item) =>
    ["Disbursed", "Closed"].includes(item.stage),
  ).length;
  return (
    <section className="cp-profile" aria-label={`${contact.name} profile`}>
      <button className="ln-button-ghost cp-back" onClick={onClose}>
        <Icon name="arrow-left" size={16} />
        Back to CRM
      </button>
      <header className="ln-panel cp-profile-header">
        <div className="cp-person">
          <Avatar name={contact.name} />
          <div>
            <p className="ln-eyebrow">CUSTOMER PROFILE</p>
            <h1>{contact.name}</h1>
            <p>
              {contact.phone}
              {contact.city && <> · {contact.city}</>}
            </p>
          </div>
        </div>
        <div className="cp-profile-actions">
          <Badge
            tone={
              contact.consent === "Opted in"
                ? "green"
                : contact.consent === "Opted out"
                  ? "red"
                  : "neutral"
            }
          >
            {contact.consent === "Unknown"
              ? "Consent unknown"
              : contact.consent}
          </Badge>
          <button
            className="ln-button ln-button-primary"
            onClick={() => onOpenContact(contact.id, application?.id)}
          >
            <Icon name="messages" size={16} />
            Open WhatsApp
          </button>
        </div>
        <div className="cp-profile-stats">
          <span>
            <strong>{applications.length}</strong> Leads
          </span>
          <span>
            <strong>{applications.length - closedCount}</strong> Active
          </span>
          <span>
            <strong>{closedCount}</strong> Closed
          </span>
          <span>
            Advisor{" "}
            {staff ? (
              <LeadAssignmentPicker leadId={application?.id} />
            ) : (
              <strong>{provided(contact.owner)}</strong>
            )}
          </span>
        </div>
      </header>
      <div className="cp-tab-wrap">
        <div
          className="ln-tabs"
          role="tablist"
          aria-label="Customer profile tabs"
        >
          {tabs.map((item) => (
            <button
              key={item}
              className={`ln-tab ${item === tab ? "is-active" : ""}`}
              role="tab"
              aria-selected={item === tab}
              aria-controls="customer-profile-content"
              onClick={() => {
                setTab(item);
                setNotice("");
              }}
            >
              {item === "Applications" ? "Leads" : item}
            </button>
          ))}
        </div>
      </div>
      {notice && (
        <div role="status" className="op-notice">
          <Icon name="check" size={16} />
          <span>{notice}</span>
        </div>
      )}
      <div
        id="customer-profile-content"
        role="tabpanel"
        aria-label={tab === "Applications" ? "Leads" : tab}
        className="cp-tab-content"
      >
        {tab === "Overview" && (
          <>
            <CustomerDetails
              contact={contact}
              data={data}
              onChange={onChange}
              onSaved={setNotice}
            />
            <section className="ln-panel cp-panel">
              <div className="cp-section-heading">
                <div>
                  <h2>Leads</h2>
                  <p>
                    Each lead keeps its own campaign, loan details and outcome.
                  </p>
                </div>
              </div>
              {applications.length ? (
                <div className="cp-application-cards">
                  {applications.map((item) => (
                    <button
                      className="cp-application-card"
                      key={item.id}
                      onClick={() => {
                        setApplicationId(item.id);
                        setTab("Applications");
                        setNotice("");
                      }}
                    >
                      <span>
                        <strong>{item.product}</strong>
                        <small>{amountLabel(item.amount)}</small>
                        <small>
                          {data.campaigns
                            .filter((campaign) =>
                              campaign.leads.some(
                                (lead) => lead.applicationId === item.id,
                              ),
                            )
                            .map((campaign) => campaign.name)
                            .join(", ") || "Unassigned campaign"}
                        </small>
                      </span>
                      <Badge
                        tone={
                          ["Disbursed", "Closed"].includes(item.stage)
                            ? "neutral"
                            : "orange"
                        }
                      >
                        {item.closure?.outcome ?? item.stage}
                      </Badge>
                      <Icon name="chevron-right" size={16} />
                    </button>
                  ))}
                </div>
              ) : (
                <EmptyState
                  title="No leads yet"
                  description="Create a lead from CRM and assign a campaign when the customer is ready."
                />
              )}
            </section>
          </>
        )}
        {(tab === "Applications" || tab === "Documents") &&
          (application ? (
            <>
              <div className="ln-panel cp-application-switch">
                <label className="ln-field">
                  Lead
                  <select
                    value={application.id}
                    onChange={(event) => {
                      setApplicationId(event.target.value);
                      setNotice("");
                    }}
                  >
                    {applications.map((item, index) => (
                      <option value={item.id} key={item.id}>
                        {item.product} ·{" "}
                        {data.campaigns
                          .filter((campaign) =>
                            campaign.leads.some(
                              (lead) => lead.applicationId === item.id,
                            ),
                          )
                          .map((campaign) => campaign.name)
                          .join(", ") || `Unassigned lead ${index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
                <Badge
                  tone={
                    ["Disbursed", "Closed"].includes(application.stage)
                      ? "neutral"
                      : "orange"
                  }
                >
                  {application.closure?.outcome ?? application.stage}
                </Badge>
              </div>
              <section className="ln-panel cp-panel" aria-label="Lead campaign">
                <DetailList
                  values={[
                    [
                      "Assigned campaign",
                      campaignNames || "Unassigned campaign",
                    ],
                    ["Sales funnel", funnelNames || "Unassigned funnel"],
                  ]}
                />
              </section>
              {tab === "Applications" ? (
                <>
                  <section className="ln-panel cp-panel">
                    <div className="cp-section-heading">
                      <div>
                        <h2>Lead status</h2>
                        <p>
                          Use Close lead to record disbursement or another final
                          outcome.
                        </p>
                      </div>
                    </div>
                    <ApplicationLifecycle
                      key={`lifecycle-${application.id}`}
                      data={data}
                      onChange={onChange}
                      application={application}
                    />
                  </section>
                  <ApplicationEditor
                    key={application.id}
                    application={application}
                    onChange={onChange}
                    onSaved={setNotice}
                  />
                </>
              ) : (
                <>
                  <ApplicationDocuments
                    key={application.id}
                    application={application}
                    onChange={onChange}
                    onSaved={setNotice}
                  />
                  <LeadAttachments
                    key={`files-${contact.id}-${application.id}`}
                    contactId={contact.id}
                    leadId={application.id}
                  />
                </>
              )}
            </>
          ) : (
            <EmptyState
              title="No leads yet"
              description="Create a lead from CRM to assign a campaign and add loan details and required documents."
            />
          ))}
        {tab === "WhatsApp history" && (
          <CustomerHistory
            key={contact.id}
            contact={contact}
            applicationId={application?.id}
            onOpenContact={onOpenContact}
          />
        )}
      </div>
    </section>
  );
}

function CustomerHistory({
  contact,
  applicationId,
  onOpenContact,
}: {
  contact: Contact;
  applicationId?: string;
  onOpenContact: WorkspacePageProps["onOpenContact"];
}) {
  const history = useConversationHistory(contact.id);
  const historyMode = useHistoryMode();
  const messages = history.messages;
  return (
    <section className="ln-panel cp-history">
      <div className="cp-section-heading">
        <div>
          <h2>WhatsApp history</h2>
          <p>Shared customer conversation · Times shown in IST.</p>
        </div>
        <button
          className="ln-button-secondary"
          onClick={() => onOpenContact(contact.id, applicationId)}
        >
          Open conversation
          <Icon name="arrow-right" size={15} />
        </button>
      </div>
      <div
        className="cp-history-messages"
        aria-label="Customer message history"
      >
        <div className="ln-history-controls">
          {history.hasMore && (
            <button
              className="ln-button-secondary"
              disabled={history.loading}
              onClick={() => void history.loadOlder()}
            >
              Load older messages
            </button>
          )}
          {historyMode === "server" && (
            <button
              className="ln-button-ghost"
              disabled={history.loading}
              onClick={() => void history.refresh()}
            >
              Refresh messages
            </button>
          )}
        </div>
        {history.loading && (
          <p role="status" className="ln-muted">
            Loading messages…
          </p>
        )}
        {history.error && (
          <p role="alert" className="ln-inline-alert">
            {history.error}
          </p>
        )}
        {messages.length ? (
          messages.map((message) =>
            message.direction === "note" ? (
              <div className="ln-chat-note" key={message.id}>
                <Icon name="note" size={14} />
                <span>
                  <strong>{message.sender}</strong> · {message.text}
                  <small>{dateLabel(message.at)}</small>
                </span>
              </div>
            ) : (
              <article
                className={`ln-message ln-message-${message.direction}`}
                key={message.id}
              >
                <span className="ln-message-sender">
                  {message.direction === "inbound"
                    ? contact.name
                    : message.sender}
                </span>
                <p>{message.text}</p>
                <footer>
                  <time dateTime={message.at}>{dateLabel(message.at)}</time>
                </footer>
              </article>
            ),
          )
        ) : !history.loading && !history.error ? (
          <EmptyState
            title="No conversation yet"
            description="Messages for this customer will appear here."
          />
        ) : null}
      </div>
    </section>
  );
}
