import { validateLoanTemplateDelivery } from "@durbash/contracts";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import type { MessageTemplate, WorkspacePageProps } from "./types";
import { makeId } from "./types";
import { Badge, EmptyState, Icon, PageHeader } from "./ui";
import { useWorkspaceActions } from "./WorkspaceActions";
import { useStaff } from "./Staff";
import { useLoanLocation } from "./navigation";
import { isSimulatorTemplate, templateStatusLabel } from "./template-status";
import {
  refreshWhatsappCloudTemplates,
  submitWhatsappCloudTemplate,
  uploadWhatsappCloudTemplateSample,
} from "./whatsapp-cloud-api";
import {
  normalizedTemplateMappings,
  templateSampleText,
  templateSources,
  templateStatuses,
  templateVariableKey,
  templateVariables,
  validateTemplateDraft,
  type TemplateMapping,
} from "./template-editor";
import "./template-editor.css";

const languages = [
  ["en", "English"],
  ["en_US", "English (US)"],
  ["en_GB", "English (UK)"],
  ["hi", "Hindi"],
  ["mr", "Marathi"],
  ["ta", "Tamil"],
  ["te", "Telugu"],
  ["kn", "Kannada"],
  ["bn", "Bengali"],
  ["gu", "Gujarati"],
  ["ml", "Malayalam"],
  ["pa", "Punjabi"],
];
const dateLabel = (value: string) =>
  new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(new Date(value));
const statusTone = (status: MessageTemplate["status"]) =>
  status === "Approved"
    ? "green"
    : status === "Rejected" || status === "Disabled"
      ? "red"
      : status === "Pending" || status === "In appeal"
        ? "orange"
        : "neutral";
const clone = (template: MessageTemplate) => structuredClone(template);
const freshDraft = (): MessageTemplate => ({
  id: makeId(),
  name: "",
  language: "en",
  category: "Marketing",
  status: "Draft",
  body: "",
  variableMappings: [],
});
const contentEditable = (template: MessageTemplate) =>
  template.status === "Draft" && !template.meta;

export function WhatsappTemplatePreview({
  template,
}: {
  template: MessageTemplate;
}) {
  return (
    <div className="ln-template-phone" aria-label="WhatsApp template preview">
      <div className="ln-template-phone-header">
        <img src="/durbash-icon.png" alt="" width={32} height={32} />
        <div>
          <strong>Your loan agency</strong>
          <small>WhatsApp Business</small>
        </div>
      </div>
      <div className="ln-template-chat">
        <span className="ln-template-preview-tag">SAMPLE PREVIEW</span>
        <div className="ln-template-bubble">
          {template.header?.format === "TEXT" && (
            <strong className="ln-template-preview-header">
              {templateSampleText(
                template,
                template.header.text ?? "",
                "HEADER",
              )}
            </strong>
          )}
          {template.header && template.header.format !== "TEXT" && (
            <div className="ln-template-preview-media">
              {template.header.format === "IMAGE" &&
              /^https:\/\//.test(template.header.mediaUrl ?? "") ? (
                <img
                  src={template.header.mediaUrl}
                  alt="Template header sample"
                />
              ) : (
                <>
                  <Icon
                    name={
                      template.header.format === "VIDEO"
                        ? "play"
                        : template.header.format === "DOCUMENT"
                          ? "file"
                          : "image"
                    }
                    size={28}
                  />
                  <span>
                    {template.header.filename ||
                      `${template.header.format[0]}${template.header.format.slice(1).toLowerCase()} header`}
                  </span>
                </>
              )}
            </div>
          )}
          <p>
            {templateSampleText(
              template,
              template.body || "Your message will appear here…",
              "BODY",
            )}
          </p>
          {template.footer && (
            <small className="ln-template-preview-footer">
              {template.footer}
            </small>
          )}
          <span className="ln-template-preview-time">
            10:30 <span aria-label="Read">✓✓</span>
          </span>
        </div>
        {template.buttons?.map((button, index) => (
          <div className="ln-template-preview-button" key={index}>
            <Icon
              name={
                button.type === "URL"
                  ? "arrow-up-right"
                  : button.type === "PHONE_NUMBER"
                    ? "phone"
                    : "message-circle"
              }
              size={15}
            />
            {button.text || "Button label"}
          </div>
        ))}
      </div>
    </div>
  );
}

export function TemplatesPage({
  data,
  onChange,
  onNavigate,
}: WorkspacePageProps) {
  const workspace = useWorkspaceActions();
  const staff = useStaff();
  const owner = staff?.session.user.role === "OWNER";
  const canEdit = !staff || staff.session.user.role !== "ADVISOR";
  const location = useLoanLocation();
  const handledSelection = useRef<string | null>(null);
  const mounted = useRef(true);
  const [selectedId, setSelectedId] = useState<string | null>(
    data.templates[0]?.id ?? null,
  );
  const [draft, setDraft] = useState<MessageTemplate | null>(null);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("All statuses");
  const [language, setLanguage] = useState("All languages");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"submit" | "refresh" | "sample" | null>(
    null,
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const ids = location.params.getAll("template");
    const id =
      location.page === "Templates" && ids.length === 1 ? ids[0] : undefined;
    if (!id) {
      handledSelection.current = null;
      return;
    }
    if (
      handledSelection.current === id ||
      !data.templates.some((item) => item.id === id)
    )
      return;
    handledSelection.current = id;
    setSelectedId(id);
    setDraft(null);
    setSearch("");
    setStatus("All statuses");
    setLanguage("All languages");
    document
      .getElementById("linked-template-preview")
      ?.focus({ preventScroll: true });
  }, [data.templates, location.page, location.params]);
  const selected = data.templates.find((item) => item.id === selectedId);
  const current = draft ?? selected;
  const deliveryIssue =
    current?.status === "Approved"
      ? validateLoanTemplateDelivery(current)
      : null;
  const creating = Boolean(
    draft && !data.templates.some((item) => item.id === draft.id),
  );
  const editable = Boolean(draft && contentEditable(draft));
  const duplicate = Boolean(
    draft &&
    data.templates.some(
      (item) =>
        item.id !== draft.id &&
        item.name === draft.name &&
        item.language === draft.language,
    ),
  );
  const issues = draft ? validateTemplateDraft(draft) : [];
  const submitIssues = selected ? validateTemplateDraft(selected, true) : [];
  const availableLanguages = [
    ...new Set(data.templates.map((item) => item.language)),
  ];
  const templates = data.templates.filter(
    (item) =>
      (status === "All statuses" || item.status === status) &&
      (language === "All languages" || item.language === language) &&
      `${item.name} ${item.body}`.toLowerCase().includes(search.toLowerCase()),
  );
  const mappings = current ? normalizedTemplateMappings(current) : [];
  const setMapping = (mapping: TemplateMapping) => {
    if (!draft) return;
    const key = templateVariableKey(mapping);
    setDraft({
      ...draft,
      variableMappings: normalizedTemplateMappings(draft).map((item) =>
        templateVariableKey(item) === key ? mapping : item,
      ),
    });
  };
  const update = (change: Partial<MessageTemplate>) => {
    if (draft) setDraft({ ...draft, ...change });
  };
  const run = async (action: "submit" | "refresh", templateId?: string) => {
    if (!owner || !workspace?.ready || busy || draft) return;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      const result =
        action === "submit" && templateId
          ? await submitWhatsappCloudTemplate(templateId)
          : await refreshWhatsappCloudTemplates(templateId);
      await workspace.refreshMetadata();
      if (mounted.current)
        setNotice(
          action === "submit"
            ? "Submitted to Meta for review. Approval is required before campaign sending."
            : `${result.updated} template${result.updated === 1 ? "" : "s"} updated from Meta.`,
        );
    } catch (reason) {
      if (mounted.current)
        setError(
          reason instanceof Error
            ? reason.message
            : "The template action could not be completed.",
        );
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const uploadSample = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !draft?.header || !owner || busy) return;
    const format = draft.header.format;
    const allowed =
      format === "IMAGE"
        ? ["image/jpeg", "image/png"]
        : format === "VIDEO"
          ? ["video/mp4"]
          : ["application/pdf"];
    if (!allowed.includes(file.type) || file.size > 10 * 1024 * 1024) {
      setError(
        `Choose ${format === "IMAGE" ? "a JPEG or PNG" : format === "VIDEO" ? "an MP4" : "a PDF"} sample up to 10 MB.`,
      );
      return;
    }
    const id = draft.id;
    setBusy("sample");
    setError("");
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () =>
          reject(new Error("The sample file could not be read."));
        reader.onload = () => {
          if (typeof reader.result !== "string") {
            reject(new Error("The sample file could not be read."));
            return;
          }
          resolve(reader.result.split(",")[1] ?? "");
        };
        reader.readAsDataURL(file);
      });
      const result = await uploadWhatsappCloudTemplateSample({
        fileName: file.name,
        mimeType: file.type,
        base64,
      });
      if (mounted.current) {
        setDraft((value) =>
          value?.id === id && value.header?.format === format
            ? {
                ...value,
                header: {
                  ...value.header,
                  exampleHandle: result.handle,
                  filename: file.name,
                },
              }
            : value,
        );
        setNotice(
          "Sample uploaded for Meta review. Save the draft to keep it.",
        );
      }
    } catch (reason) {
      if (mounted.current)
        setError(
          reason instanceof Error ? reason.message : "Sample upload failed.",
        );
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const save = () => {
    if (
      !draft ||
      issues.length ||
      duplicate ||
      busy ||
      (workspace && !workspace.ready)
    )
      return;
    const saved = {
      ...draft,
      variableMappings: normalizedTemplateMappings(draft),
    };
    onChange((previous) => ({
      ...previous,
      templates: creating
        ? [...previous.templates, saved]
        : previous.templates.map((item) =>
            item.id === saved.id ? saved : item,
          ),
    }));
    setSelectedId(saved.id);
    setDraft(null);
    setNotice(
      "Template saved. Submit for Meta review once the workspace finishes saving.",
    );
    setError("");
  };
  return (
    <div className="ln-template-page">
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Message templates"
        description="Create, preview and manage your WhatsApp messages."
        action={
          <div className="ln-template-actions">
            {owner && (
              <button
                className="ln-button-secondary"
                disabled={Boolean(busy) || Boolean(draft) || !workspace?.ready}
                onClick={() => void run("refresh")}
              >
                <Icon name="refresh" size={16} />
                {busy === "refresh" ? "Refreshing…" : "Refresh statuses"}
              </button>
            )}
            <button
              className="ln-button"
              disabled={!canEdit || Boolean(busy)}
              onClick={() => {
                setDraft(freshDraft());
                setNotice("");
                setError("");
              }}
            >
              <Icon name="plus" size={17} />
              Create template
            </button>
          </div>
        }
      />
      {(notice || error) && (
        <p
          className={`ln-template-notice ${error ? "is-error" : ""}`}
          role={error ? "alert" : "status"}
        >
          {error || notice}
        </p>
      )}
      <div className="ln-template-toolbar">
        <label className="ln-template-search">
          <Icon name="search" size={16} />
          <input
            aria-label="Search templates"
            placeholder="Search templates…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <select
          aria-label="Template status"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option>All statuses</option>
          {templateStatuses.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <select
          aria-label="Template language"
          value={language}
          onChange={(event) => setLanguage(event.target.value)}
        >
          <option>All languages</option>
          {availableLanguages.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <span className="ln-muted">{templates.length} templates</span>
      </div>
      <div className="ln-template-layout">
        <aside className="ln-panel ln-template-list" aria-label="Templates">
          {templates.map((template) => (
            <button
              key={template.id}
              disabled={Boolean(busy)}
              className={`ln-template-list-row ${selectedId === template.id && !creating ? "is-selected" : ""}`}
              onClick={() => {
                setSelectedId(template.id);
                setDraft(null);
                setNotice("");
                setError("");
              }}
            >
              <div>
                <strong>{template.name}</strong>
                <Badge tone={statusTone(template.status)}>
                  {templateStatusLabel(template)}
                </Badge>
              </div>
              <p>{template.body}</p>
              <small>
                {template.language} · {template.category}
                {template.header
                  ? ` · ${template.header.format.toLowerCase()} header`
                  : ""}
              </small>
            </button>
          ))}
          {!templates.length && (
            <EmptyState
              title="No templates found"
              description="Create a template or adjust the filters."
            />
          )}
        </aside>
        <section
          className="ln-panel ln-template-detail"
          id="linked-template-preview"
          tabIndex={-1}
        >
          {current ? (
            <>
              <div className="ln-template-detail-heading">
                <div>
                  <h2>
                    {creating
                      ? "Create a template"
                      : draft
                        ? editable
                          ? "Edit draft"
                          : "Variable mappings"
                        : current.name}
                  </h2>
                  <p>
                    {draft
                      ? editable
                        ? "Build your message and review the preview before saving."
                        : "Template content stays as approved by Meta. Map variables and add delivery media here."
                      : `${current.language} · ${current.category}`}
                  </p>
                </div>
                <Badge tone={statusTone(current.status)}>
                  {templateStatusLabel(current)}
                </Badge>
              </div>
              <div className="ln-template-detail-columns">
                <div className="ln-template-editor">
                  {draft ? (
                    <>
                      <fieldset
                        disabled={Boolean(busy)}
                        className="ln-template-fields"
                      >
                        <div className="ln-template-field-grid">
                          <label className="ln-field">
                            <span>Template name</span>
                            <input
                              aria-label="Template name"
                              readOnly={!editable}
                              value={draft.name}
                              maxLength={512}
                              placeholder="home_loan_welcome"
                              onChange={(event) =>
                                update({ name: event.target.value })
                              }
                            />
                            <small>
                              Lowercase letters, numbers and underscores.
                            </small>
                          </label>
                          <label className="ln-field">
                            <span>Language</span>
                            <select
                              aria-label="Language"
                              disabled={!editable}
                              value={draft.language}
                              onChange={(event) =>
                                update({ language: event.target.value })
                              }
                            >
                              {!languages.some(
                                ([value]) => value === draft.language,
                              ) && (
                                <option value={draft.language}>
                                  {draft.language}
                                </option>
                              )}
                              {languages.map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label} · {value}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="ln-field">
                            <span>Category</span>
                            <select
                              aria-label="Category"
                              disabled={!editable}
                              value={draft.category}
                              onChange={(event) =>
                                update({
                                  category: event.target
                                    .value as MessageTemplate["category"],
                                })
                              }
                            >
                              <option>Marketing</option>
                              <option>Utility</option>
                            </select>
                          </label>
                          <label className="ln-field">
                            <span>Header</span>
                            <select
                              aria-label="Header"
                              disabled={!editable}
                              value={draft.header?.format ?? "NONE"}
                              onChange={(event) => {
                                const format = event.target.value;
                                update({
                                  header:
                                    format === "NONE"
                                      ? undefined
                                      : {
                                          format: format as NonNullable<
                                            MessageTemplate["header"]
                                          >["format"],
                                          ...(format === "TEXT"
                                            ? { text: "" }
                                            : {}),
                                        },
                                });
                              }}
                            >
                              <option value="NONE">None</option>
                              <option value="TEXT">Text</option>
                              <option value="IMAGE">Image</option>
                              <option value="VIDEO">Video</option>
                              <option value="DOCUMENT">Document</option>
                            </select>
                          </label>
                        </div>
                        {draft.header?.format === "TEXT" && (
                          <label className="ln-field">
                            <span>Header text</span>
                            <input
                              aria-label="Header text"
                              readOnly={!editable}
                              value={draft.header.text ?? ""}
                              maxLength={60}
                              placeholder="A home loan for {{1}}"
                              onChange={(event) =>
                                update({
                                  header: {
                                    ...draft.header!,
                                    text: event.target.value,
                                  },
                                })
                              }
                            />
                          </label>
                        )}
                        {draft.header && draft.header.format !== "TEXT" && (
                          <div className="ln-template-media-fields">
                            {editable && (
                              <label className="ln-field">
                                <span>Sample for Meta review</span>
                                <input
                                  type="file"
                                  disabled={!owner}
                                  accept={
                                    draft.header.format === "IMAGE"
                                      ? "image/jpeg,image/png"
                                      : draft.header.format === "VIDEO"
                                        ? "video/mp4"
                                        : "application/pdf"
                                  }
                                  onChange={(event) => void uploadSample(event)}
                                />
                                <small>
                                  {busy === "sample"
                                    ? "Uploading…"
                                    : draft.header.exampleHandle
                                      ? `Sample ready${draft.header.filename ? `: ${draft.header.filename}` : ""}`
                                      : "Owner can upload a sample, up to 10 MB."}
                                </small>
                              </label>
                            )}
                            <label className="ln-field">
                              <span>Media URL for customer delivery</span>
                              <input
                                type="url"
                                placeholder="https://example.com/home-loan-guide.pdf"
                                value={draft.header.mediaUrl ?? ""}
                                onChange={(event) =>
                                  update({
                                    header: {
                                      ...draft.header!,
                                      mediaUrl: event.target.value,
                                    },
                                  })
                                }
                              />
                              <small>
                                The sample is for review. This HTTPS URL
                                supplies the file sent to customers.
                              </small>
                            </label>
                            {draft.header.format === "DOCUMENT" && (
                              <label className="ln-field">
                                <span>Document filename</span>
                                <input
                                  value={draft.header.filename ?? ""}
                                  maxLength={128}
                                  onChange={(event) =>
                                    update({
                                      header: {
                                        ...draft.header!,
                                        filename: event.target.value,
                                      },
                                    })
                                  }
                                />
                              </label>
                            )}
                          </div>
                        )}
                        <label className="ln-field">
                          <span>Message body</span>
                          <textarea
                            aria-label="Message body"
                            readOnly={!editable}
                            value={draft.body}
                            rows={6}
                            maxLength={1024}
                            placeholder="Hi {{name}}, thank you for your interest in a {{loan_type}}."
                            onChange={(event) =>
                              update({ body: event.target.value })
                            }
                          />
                          <small>
                            Use {"{{name}}"} or {"{{1}}"} for variables.{" "}
                            {draft.body.length}/1,024 characters.
                          </small>
                        </label>
                        <label className="ln-field">
                          <span>
                            Footer <small>Optional</small>
                          </span>
                          <input
                            aria-label="Footer"
                            readOnly={!editable}
                            value={draft.footer ?? ""}
                            maxLength={60}
                            placeholder="Durbash · Your loan assistance partner"
                            onChange={(event) =>
                              update({ footer: event.target.value })
                            }
                          />
                        </label>
                        <div className="ln-template-section-heading">
                          <h3>Buttons</h3>
                          {editable && (
                            <button
                              className="ln-button-ghost"
                              type="button"
                              disabled={(draft.buttons?.length ?? 0) >= 10}
                              onClick={() =>
                                update({
                                  buttons: [
                                    ...(draft.buttons ?? []),
                                    { type: "QUICK_REPLY", text: "" },
                                  ],
                                })
                              }
                            >
                              <Icon name="plus" size={15} />
                              Add button
                            </button>
                          )}
                        </div>
                        {draft.buttons?.map((button, index) => (
                          <div
                            className="ln-template-button-editor"
                            key={index}
                          >
                            <div>
                              <label className="ln-field">
                                <span>Button {index + 1} type</span>
                                <select
                                  disabled={!editable}
                                  value={button.type}
                                  onChange={(event) =>
                                    update({
                                      buttons: draft.buttons!.map((value, i) =>
                                        i === index
                                          ? {
                                              type: event.target
                                                .value as typeof button.type,
                                              text: value.text,
                                            }
                                          : value,
                                      ),
                                    })
                                  }
                                >
                                  <option value="QUICK_REPLY">
                                    Quick reply
                                  </option>
                                  <option value="URL">Website</option>
                                  <option value="PHONE_NUMBER">
                                    Call phone number
                                  </option>
                                </select>
                              </label>
                              <label className="ln-field">
                                <span>Label</span>
                                <input
                                  readOnly={!editable}
                                  value={button.text}
                                  maxLength={25}
                                  onChange={(event) =>
                                    update({
                                      buttons: draft.buttons!.map((value, i) =>
                                        i === index
                                          ? {
                                              ...value,
                                              text: event.target.value,
                                            }
                                          : value,
                                      ),
                                    })
                                  }
                                />
                              </label>
                              {editable && (
                                <button
                                  type="button"
                                  className="ln-button-ghost"
                                  aria-label={`Remove button ${index + 1}`}
                                  onClick={() =>
                                    update({
                                      buttons: draft.buttons!.filter(
                                        (_, i) => i !== index,
                                      ),
                                    })
                                  }
                                >
                                  <Icon name="x" size={16} />
                                </button>
                              )}
                            </div>
                            {button.type === "URL" && (
                              <label className="ln-field">
                                <span>Website URL</span>
                                <input
                                  readOnly={!editable}
                                  value={button.url ?? ""}
                                  placeholder="https://example.com/apply/{{1}}"
                                  onChange={(event) =>
                                    update({
                                      buttons: draft.buttons!.map((value, i) =>
                                        i === index
                                          ? {
                                              ...value,
                                              url: event.target.value,
                                            }
                                          : value,
                                      ),
                                    })
                                  }
                                />
                                <small>
                                  For a personalized URL, put {"{{1}}"} at the
                                  end and map its value below.
                                </small>
                              </label>
                            )}
                            {button.type === "PHONE_NUMBER" && (
                              <label className="ln-field">
                                <span>Phone number</span>
                                <input
                                  readOnly={!editable}
                                  value={button.phoneNumber ?? ""}
                                  placeholder="+919876543210"
                                  onChange={(event) =>
                                    update({
                                      buttons: draft.buttons!.map((value, i) =>
                                        i === index
                                          ? {
                                              ...value,
                                              phoneNumber: event.target.value,
                                            }
                                          : value,
                                      ),
                                    })
                                  }
                                />
                              </label>
                            )}
                          </div>
                        ))}
                        {!draft.buttons?.length && (
                          <p className="ln-muted ln-template-small">
                            No buttons added.
                          </p>
                        )}
                        {Boolean(mappings.length) && (
                          <>
                            <div className="ln-template-section-heading">
                              <h3>Variables</h3>
                              <small>
                                Samples appear in the preview and Meta review.
                              </small>
                            </div>
                            {mappings.map((mapping) => (
                              <div
                                className="ln-template-variable"
                                key={templateVariableKey(mapping)}
                              >
                                <strong>
                                  {mapping.component === "BUTTON"
                                    ? `Button ${(mapping.buttonIndex ?? 0) + 1}`
                                    : mapping.component === "HEADER"
                                      ? "Header"
                                      : "Body"}{" "}
                                  · {"{{"}
                                  {mapping.parameter}
                                  {"}}"}
                                </strong>
                                <div className="ln-template-field-grid">
                                  <label className="ln-field">
                                    <span>Value source</span>
                                    <select
                                      value={mapping.source}
                                      onChange={(event) =>
                                        setMapping({
                                          ...mapping,
                                          source: event.target
                                            .value as TemplateMapping["source"],
                                        })
                                      }
                                    >
                                      {templateSources.map((source) => (
                                        <option
                                          key={source.value}
                                          value={source.value}
                                        >
                                          {source.label}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                  <label className="ln-field">
                                    <span>Sample value</span>
                                    <input
                                      value={mapping.sample}
                                      maxLength={1024}
                                      placeholder="Rahul"
                                      onChange={(event) =>
                                        setMapping({
                                          ...mapping,
                                          sample: event.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  {mapping.source === "literal" && (
                                    <label className="ln-field">
                                      <span>Fixed value sent to customers</span>
                                      <input
                                        value={mapping.value ?? ""}
                                        maxLength={1024}
                                        onChange={(event) =>
                                          setMapping({
                                            ...mapping,
                                            value: event.target.value,
                                          })
                                        }
                                      />
                                    </label>
                                  )}
                                </div>
                              </div>
                            ))}
                          </>
                        )}
                      </fieldset>
                      {(issues.length > 0 || duplicate) && (
                        <div className="ln-template-validation" role="status">
                          {issues.map((issue) => (
                            <p key={issue}>{issue}</p>
                          ))}
                          {duplicate && (
                            <p>
                              A template with this name and language already
                              exists.
                            </p>
                          )}
                        </div>
                      )}
                      <div className="ln-template-actions">
                        <button
                          className="ln-button-secondary"
                          disabled={Boolean(busy)}
                          onClick={() => setDraft(null)}
                        >
                          Cancel
                        </button>
                        <button
                          className="ln-button"
                          disabled={
                            Boolean(busy) ||
                            Boolean(workspace && !workspace.ready) ||
                            Boolean(issues.length) ||
                            duplicate
                          }
                          onClick={save}
                        >
                          {editable ? "Save draft" : "Save mappings"}
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <dl className="ln-template-meta">
                        <div>
                          <dt>Template name</dt>
                          <dd>{current.name}</dd>
                        </div>
                        <div>
                          <dt>Language</dt>
                          <dd>{current.language}</dd>
                        </div>
                        <div>
                          <dt>Category</dt>
                          <dd>{current.category}</dd>
                        </div>
                        <div>
                          <dt>Variables</dt>
                          <dd>{templateVariables(current).length || "None"}</dd>
                        </div>
                        {current.meta && (
                          <>
                            <div>
                              <dt>Meta template ID</dt>
                              <dd>{current.meta.id}</dd>
                            </div>
                            {current.meta.submittedAt && (
                              <div>
                                <dt>Submitted</dt>
                                <dd>
                                  {dateLabel(current.meta.submittedAt)} IST
                                </dd>
                              </div>
                            )}
                            <div>
                              <dt>Last checked</dt>
                              <dd>
                                {dateLabel(current.meta.lastCheckedAt)} IST
                              </dd>
                            </div>
                          </>
                        )}
                      </dl>
                      {current.meta?.rejectionReason && (
                        <div className="ln-template-validation" role="alert">
                          <strong>Meta review reason</strong>
                          <p>{current.meta.rejectionReason}</p>
                        </div>
                      )}
                      {deliveryIssue && (
                        <div className="ln-template-validation" role="alert">
                          <strong>Before using this template</strong>
                          <p>{deliveryIssue}</p>
                        </div>
                      )}
                      <p className="ln-template-small ln-muted">
                        {isSimulatorTemplate(current)
                          ? "Ready for simulator use only. Real WhatsApp messages need Meta approval."
                          : current.status === "Draft"
                            ? "Save your message, then submit it to Meta for review. Drafts cannot start a live campaign."
                            : current.status === "Pending"
                              ? "Meta is reviewing this template. Refresh its status to check the decision."
                              : "Template approval and exact content are checked again before live sending."}
                      </p>
                      <div className="ln-template-actions">
                        {canEdit && current.status !== "Deleted" && (
                          <button
                            className="ln-button-secondary"
                            disabled={
                              Boolean(busy) ||
                              Boolean(workspace && !workspace.ready)
                            }
                            onClick={() => {
                              setDraft(clone(current));
                              setNotice("");
                              setError("");
                            }}
                          >
                            <Icon name="edit" size={15} />
                            {contentEditable(current)
                              ? "Edit draft"
                              : "Edit mappings"}
                          </button>
                        )}
                        {owner &&
                          current.status === "Draft" &&
                          !isSimulatorTemplate(current) && (
                            <button
                              className="ln-button"
                              disabled={
                                Boolean(busy) ||
                                !workspace?.ready ||
                                Boolean(submitIssues.length)
                              }
                              onClick={() => void run("submit", current.id)}
                            >
                              {busy === "submit"
                                ? "Submitting…"
                                : "Submit for Meta review"}
                            </button>
                          )}
                        {owner && current.meta && (
                          <button
                            className="ln-button-secondary"
                            disabled={Boolean(busy) || !workspace?.ready}
                            onClick={() => void run("refresh", current.id)}
                          >
                            <Icon name="refresh" size={15} />
                            Refresh status
                          </button>
                        )}
                        {current.status === "Draft" &&
                          workspace?.capabilities?.channel === "whap" &&
                          canEdit && (
                            <button
                              className="ln-button-secondary"
                              disabled={Boolean(busy) || !workspace.ready}
                              onClick={() => {
                                onChange((previous) => ({
                                  ...previous,
                                  templates: previous.templates.map((item) =>
                                    item.id === current.id
                                      ? {
                                          ...item,
                                          name: isSimulatorTemplate(item)
                                            ? item.name
                                            : `simulator_${item.name}`,
                                          status: "Approved",
                                        }
                                      : item,
                                  ),
                                }));
                                setNotice(
                                  "Template enabled for the simulator. Meta approval has not been requested.",
                                );
                              }}
                            >
                              Enable for simulator
                            </button>
                          )}
                        {canEdit && current.meta && (
                          <button
                            className="ln-button-secondary"
                            disabled={Boolean(busy)}
                            onClick={() => {
                              setDraft({
                                ...clone(current),
                                id: makeId(),
                                name: `${current.name}_v2`.slice(0, 512),
                                status: "Draft",
                                meta: undefined,
                              });
                            }}
                          >
                            Duplicate as draft
                          </button>
                        )}
                        {current.status === "Approved" && (
                          <button
                            className="ln-button-secondary"
                            onClick={() => onNavigate("Campaigns")}
                          >
                            Go to campaigns{" "}
                            <Icon name="arrow-right" size={15} />
                          </button>
                        )}
                      </div>
                      {owner &&
                        current.status === "Draft" &&
                        submitIssues.length > 0 && (
                          <div className="ln-template-validation">
                            <strong>Before submitting</strong>
                            {submitIssues.map((issue) => (
                              <p key={issue}>{issue}</p>
                            ))}
                          </div>
                        )}
                      {!owner && workspace && (
                        <p className="ln-template-small ln-muted">
                          Only the workspace Owner can submit templates and
                          refresh their Meta status.
                        </p>
                      )}
                    </>
                  )}
                </div>
                <aside className="ln-template-preview-column">
                  <h3>WhatsApp preview</h3>
                  <WhatsappTemplatePreview template={current} />
                  <p className="ln-template-small ln-muted">
                    Preview uses sample values. Actual messages use the customer
                    and campaign values you mapped.
                  </p>
                </aside>
              </div>
            </>
          ) : (
            <EmptyState
              title="Choose a template"
              description="Select a saved template or create your first message."
            />
          )}
        </section>
      </div>
    </div>
  );
}
