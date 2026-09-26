import { useMessageSummaries } from "./ConversationHistory";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  ApplicationStage,
  Funnel,
  LibraryDocument,
  LoanProduct,
  MessageTemplate,
  Page,
  StageFollowUp,
  WorkspacePageProps,
} from "./types";
import { applicationStages, initials, loanProducts, makeId } from "./types";
import { Avatar, Badge, EmptyState, Icon, PageHeader } from "./ui";
import {
  AgentGenerationGuide,
  AgentImportPanel,
  AgentJsonPreview,
  agentLanguage,
  downloadAgentFile,
} from "./AgentImportPanel";
import "./ManagePages.css";
import { serializeAgentDocument } from "./agent-json";
import { FollowUpEditor } from "./FollowUpEditor";
import { FollowUpPreview } from "./FollowUpPreview";
import { useWorkspaceActions } from "./WorkspaceActions";
import { isSimulatorTemplate, templateStatusLabel } from "./template-status";
import { useLoanLocation } from "./navigation";
import { ConnectedLibraryPage } from "./LibraryPage";

const languages = [
  "English",
  "Hindi",
  "Marathi",
  "Tamil",
  "Telugu",
  "Kannada",
  "Bengali",
  "Gujarati",
  "Malayalam",
  "Punjabi",
];
const productIcon: Record<LoanProduct, string> = {
  "Home loan": "home",
  "Personal loan": "user",
  "Business loan": "briefcase",
  "Vehicle loan": "car",
  "Education loan": "graduation",
  "Loan against property": "building",
};

/** Apply a destination once, so workspace refreshes cannot replace a draft or
 * reopen a panel the user has closed. Delayed workspace data can still resolve
 * an initially unavailable ID. Selection itself never writes workspace data. */
function useLinkedEntitySelection<Entity extends { id: string }>(
  page: Page,
  parameter: string,
  entities: readonly Entity[],
  onSelect: (entity: Entity) => void,
  panelId: string,
) {
  const location = useLoanLocation();
  const requestedIds = location.params.getAll(parameter);
  const requestedId =
    location.page === page && requestedIds.length === 1
      ? requestedIds[0]
      : undefined;
  const handledId = useRef<string | undefined>(undefined);
  const select = useRef(onSelect);
  select.current = onSelect;
  const [focusRequest, setFocusRequest] = useState(0);

  useEffect(() => {
    if (requestedId === undefined) {
      handledId.current = undefined;
      return;
    }
    if (handledId.current === requestedId) return;
    const entity = entities.find((item) => item.id === requestedId);
    if (!entity) {
      handledId.current = undefined;
      return;
    }
    handledId.current = requestedId;
    select.current(entity);
    setFocusRequest((request) => request + 1);
  }, [requestedId, entities]);

  useEffect(() => {
    if (!focusRequest) return;
    const panel = document.getElementById(panelId);
    panel?.scrollIntoView({ block: "start", behavior: "smooth" });
    panel?.focus({ preventScroll: true });
  }, [focusRequest, panelId]);
}

function FilterSearch({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <label className="ln-manage-search">
      <Icon name="search" size={17} />
      <input
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function FunnelsPage({ data, onChange }: WorkspacePageProps) {
  const workspace = useWorkspaceActions();
  const [product, setProduct] = useState("All products");
  const [editing, setEditing] = useState<Funnel | null>(null);
  const creating = Boolean(
    editing && !data.funnels.some((funnel) => funnel.id === editing.id),
  );
  const duplicateName = Boolean(
    editing &&
    data.funnels.some(
      (funnel) =>
        funnel.id !== editing.id &&
        funnel.name.trim().toLowerCase() === editing.name.trim().toLowerCase(),
    ),
  );
  const [notice, setNotice] = useState("");
  const [followUpSelection, setFollowUpSelection] = useState<{
    funnelId: string;
    stage: ApplicationStage;
  } | null>(null);
  const [preview, setPreview] = useState<{
    funnelId: string;
    stage: ApplicationStage;
    config: StageFollowUp;
  } | null>(null);
  useLinkedEntitySelection(
    "Funnels",
    "funnel",
    data.funnels,
    (funnel) => {
      setEditing({ ...funnel, stages: [...funnel.stages] });
      setProduct(funnel.product);
      setFollowUpSelection(null);
      setPreview(null);
      setNotice("");
    },
    "linked-funnel-editor",
  );
  const selectedFunnel = data.funnels.find(
    (funnel) => funnel.id === followUpSelection?.funnelId,
  );
  const previewFunnel = data.funnels.find(
    (funnel) => funnel.id === preview?.funnelId,
  );
  const funnels = data.funnels.filter(
    (funnel) => product === "All products" || funnel.product === product,
  );
  const stageTotal = (funnel: Funnel, stage: ApplicationStage) =>
    data.applications.filter(
      (application) =>
        application.product === funnel.product && application.stage === stage,
    ).length;
  function moveStage(index: number, direction: number) {
    if (!editing) return;
    const stages = [...editing.stages];
    const current = stages[index];
    const adjacent = stages[index + direction];
    if (!current || !adjacent) return;
    [stages[index], stages[index + direction]] = [adjacent, current];
    setEditing({ ...editing, stages });
  }
  return (
    <div className="ln-manage-page">
      <PageHeader
        eyebrow="CAMPAIGN MANAGEMENT"
        title="Funnels"
        description="A clear next step for every loan application."
        action={
          <button
            className="ln-button"
            onClick={() => {
              setEditing({
                id: makeId(),
                name: "",
                product:
                  product === "All products"
                    ? "Home loan"
                    : (product as LoanProduct),
                stages: [...applicationStages],
                followUps: {},
              });
              setFollowUpSelection(null);
              setPreview(null);
              setNotice("");
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            <Icon name="plus" size={17} />
            Create funnel
          </button>
        }
      />
      <div className="ln-toolbar">
        <div className="ln-tabs" aria-label="Funnel products">
          <button
            className={`ln-tab ${product === "All products" ? "is-active" : ""}`}
            onClick={() => setProduct("All products")}
          >
            All products <span>{data.funnels.length}</span>
          </button>
        </div>
        <label className="ln-field ln-manage-filter">
          <span className="ln-sr-only">Filter by loan product</span>
          <select
            value={product}
            onChange={(event) => setProduct(event.target.value)}
          >
            <option>All products</option>
            {loanProducts.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
      </div>
      {notice && (
        <p className="ln-manage-notice" role="status">
          <Icon name="check" size={16} />
          {notice}
        </p>
      )}
      <div className="ln-manage-banner">
        <div className="ln-manage-product-icon">
          <Icon name="clock" size={21} />
        </div>
        <div>
          <strong>A thoughtful follow-up, at the right time.</strong>
          <p>
            Give each stage its own message sequence and delays. Open a stage to
            configure follow-ups and preview its timing in IST.
          </p>
        </div>
        <Badge tone="orange">
          {data.funnels.reduce(
            (count, funnel) =>
              count +
              Object.values(funnel.followUps ?? {}).filter(
                (config) => config?.enabled,
              ).length,
            0,
          )}{" "}
          stages enabled
        </Badge>
      </div>
      {selectedFunnel && followUpSelection && (
        <FollowUpEditor
          key={`${selectedFunnel.id}-${followUpSelection.stage}`}
          funnel={selectedFunnel}
          initialStage={followUpSelection.stage}
          templates={data.templates}
          onClose={() => {
            setFollowUpSelection(null);
            setPreview(null);
          }}
          onSave={(stage, config, changes) => {
            onChange((previous) => ({
              ...previous,
              funnels: previous.funnels.map((funnel) =>
                funnel.id === selectedFunnel.id
                  ? {
                      ...funnel,
                      followUps: {
                        ...funnel.followUps,
                        ...changes,
                        [stage]: config,
                      },
                    }
                  : funnel,
              ),
            }));
            setNotice(
              `${stage} follow-ups saved for ${selectedFunnel.name}. ${workspace?.capabilities?.followUps ? "The Whap scheduler applies these rules to eligible new stage entries. Editing a running sequence cancels its remaining messages." : "The schedule is saved; an enabled sender and scheduler are required for delivery."}`,
            );
            setFollowUpSelection(null);
            setPreview(null);
          }}
          onPreview={(stage, config) =>
            setPreview({ funnelId: selectedFunnel.id, stage, config })
          }
        />
      )}
      {preview && previewFunnel && (
        <FollowUpPreview
          key={`${preview.funnelId}-${preview.stage}`}
          data={data}
          funnel={previewFunnel}
          stage={preview.stage}
          config={preview.config}
          onClose={() => setPreview(null)}
        />
      )}
      {editing && (
        <form
          key={editing.id}
          id="linked-funnel-editor"
          tabIndex={-1}
          className="ln-panel ln-manage-editor"
          aria-label={creating ? "Create funnel" : "Edit funnel"}
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !editing.name.trim() ||
              editing.stages.length === 0 ||
              duplicateName
            )
              return;
            onChange((previous) => ({
              ...previous,
              funnels: creating
                ? [
                    ...previous.funnels,
                    { ...editing, name: editing.name.trim() },
                  ]
                : previous.funnels.map((funnel) =>
                    funnel.id === editing.id
                      ? {
                          ...funnel,
                          name: editing.name.trim(),
                          stages: editing.stages,
                          followUps: Object.fromEntries(
                            Object.entries(funnel.followUps ?? {}).filter(
                              ([stage]) =>
                                editing.stages.includes(
                                  stage as ApplicationStage,
                                ),
                            ),
                          ),
                        }
                      : funnel,
                  ),
            }));
            setNotice(
              creating
                ? `${editing.name.trim()} created. Open a stage to add follow-up messages.`
                : `${editing.name.trim()} updated. Existing application records are preserved.`,
            );
            if (creating) setProduct(editing.product);
            setEditing(null);
          }}
        >
          <div className="ln-title-row">
            <div>
              <span className="ln-manage-kicker">
                {creating ? "NEW FUNNEL" : "EDIT FUNNEL"}
              </span>
              <h2>{creating ? "Create a funnel" : editing.product}</h2>
            </div>
            <button
              type="button"
              className="ln-button-ghost"
              onClick={() => setEditing(null)}
              aria-label="Close funnel editor"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <label className="ln-field">
            <span>Funnel name</span>
            <input
              required
              autoFocus={creating}
              maxLength={120}
              placeholder="e.g. Home loan · First-time buyers"
              value={editing.name}
              onChange={(event) =>
                setEditing({ ...editing, name: event.target.value })
              }
            />
          </label>
          {duplicateName && (
            <p className="ln-manage-error" role="alert">
              A funnel with this name already exists. Choose a different name.
            </p>
          )}
          {creating && (
            <label className="ln-field">
              <span>Loan product</span>
              <select
                value={editing.product}
                onChange={(event) =>
                  setEditing({
                    ...editing,
                    product: event.target.value as LoanProduct,
                  })
                }
              >
                {loanProducts.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
          )}
          <p className="ln-muted">
            {creating
              ? "Choose your stages and arrange their order. Add follow-up messages after creating the funnel."
              : "Choose stages and arrange their order. Stages currently used by applications stay available."}
          </p>
          <div className="ln-manage-funnel-edit">
            <div className="ln-manage-stage-options">
              {applicationStages.map((stage) => {
                const checked = editing.stages.includes(stage);
                const occupied = !creating && stageTotal(editing, stage) > 0;
                return (
                  <label className="ln-manage-checkbox" key={stage}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={checked && occupied}
                      onChange={(event) =>
                        setEditing({
                          ...editing,
                          stages: event.target.checked
                            ? [...editing.stages, stage]
                            : editing.stages.filter((item) => item !== stage),
                        })
                      }
                    />
                    <span>{stage}</span>
                    {occupied && (
                      <small>{stageTotal(editing, stage)} in stage</small>
                    )}
                  </label>
                );
              })}
            </div>
            <ol className="ln-manage-order">
              {editing.stages.map((stage, index) => (
                <li key={stage}>
                  <span className="ln-manage-step-number">{index + 1}</span>
                  <span>{stage}</span>
                  <div>
                    <button
                      type="button"
                      className="ln-button-ghost"
                      disabled={index === 0}
                      onClick={() => moveStage(index, -1)}
                      aria-label={`Move ${stage} earlier`}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="ln-button-ghost"
                      disabled={index === editing.stages.length - 1}
                      onClick={() => moveStage(index, 1)}
                      aria-label={`Move ${stage} later`}
                    >
                      ↓
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          </div>
          {editing.stages.length === 0 && (
            <p className="ln-manage-error">Select at least one stage.</p>
          )}
          <div className="ln-manage-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => setEditing(null)}
            >
              Cancel
            </button>
            <button
              className="ln-button"
              disabled={
                !editing.name.trim() ||
                editing.stages.length === 0 ||
                duplicateName
              }
            >
              {creating ? "Create funnel" : "Save funnel"}
            </button>
          </div>
        </form>
      )}
      <div className="ln-manage-funnel-grid">
        {funnels.map((funnel) => {
          const total = data.applications.filter(
            (application) => application.product === funnel.product,
          ).length;
          const assignedCampaigns = data.campaigns.filter(
            (campaign) => campaign.funnelId === funnel.id,
          ).length;
          return (
            <article className="ln-panel ln-manage-funnel-card" key={funnel.id}>
              <div className="ln-manage-card-heading">
                <div className="ln-manage-product-icon">
                  <Icon name={productIcon[funnel.product]} size={21} />
                </div>
                <Badge tone="orange">{funnel.product}</Badge>
              </div>
              <h2>{funnel.name}</h2>
              <p className="ln-muted">
                {total}{" "}
                {total === 1 ? "product application" : "product applications"} ·{" "}
                {assignedCampaigns}{" "}
                {assignedCampaigns === 1 ? "campaign" : "campaigns"}
              </p>
              <ol className="ln-manage-stage-list">
                {funnel.stages.map((stage, index) => (
                  <li key={stage}>
                    <span className="ln-manage-stage-dot" />
                    <button
                      className="ln-funnel-stage-button"
                      aria-label={`Follow-ups for ${stage}`}
                      onClick={() => {
                        setEditing(null);
                        setPreview(null);
                        setFollowUpSelection({ funnelId: funnel.id, stage });
                        setNotice("");
                      }}
                    >
                      <span>{stage}</span>
                      <small>
                        {funnel.followUps?.[stage]?.enabled
                          ? `${funnel.followUps[stage].steps.length} messages`
                          : "Add follow-ups"}
                      </small>
                    </button>
                    <strong title="Applications for this loan product">
                      {stageTotal(funnel, stage)}
                    </strong>
                    {index !== funnel.stages.length - 1 && (
                      <span className="ln-manage-stage-line" />
                    )}
                  </li>
                ))}
              </ol>
              <button
                className="ln-button-secondary ln-manage-card-action"
                onClick={() => {
                  setEditing({ ...funnel, stages: [...funnel.stages] });
                  setFollowUpSelection(null);
                  setPreview(null);
                  setNotice("");
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              >
                <Icon name="edit" size={15} />
                Edit stages
              </button>
            </article>
          );
        })}
      </div>
      {funnels.length === 0 && (
        <EmptyState
          title="No funnel for this product"
          description="Choose another loan product to view its configured funnel."
          action={
            <button
              className="ln-button-secondary"
              onClick={() => setProduct("All products")}
            >
              Show all funnels
            </button>
          }
        />
      )}
    </div>
  );
}

function AgentsPage({ data, onChange }: WorkspacePageProps) {
  const [editing, setEditing] = useState<Agent | null>(null);
  const [importing, setImporting] = useState<Agent | "new" | null>(null);
  const [notice, setNotice] = useState("");
  useLinkedEntitySelection(
    "AI Agents",
    "agent",
    data.agents,
    (agent) => {
      setEditing({ ...agent, languages: [...agent.languages] });
      setImporting(null);
      setNotice("");
    },
    "linked-agent-editor",
  );
  return (
    <div className="ln-manage-page">
      <PageHeader
        eyebrow="CONFIGURATION"
        title="AI Agents"
        description="Your loan specialists, with a human always in the loop."
        action={
          <button
            className="ln-button"
            onClick={() => {
              setEditing(null);
              setImporting("new");
              setNotice("");
            }}
          >
            <Icon name="plus" size={17} />
            Create agent
          </button>
        }
      />
      <div className="ln-manage-banner">
        <div className="ln-manage-product-icon">
          <Icon name="sparkles" size={21} />
        </div>
        <div>
          <strong>Your agent, ready to import.</strong>
          <p>
            Generate your agent in ChatGPT, upload its JSON, and review the
            conversation. Configurations are saved to this workspace; no live
            agent runs.
          </p>
        </div>
        <Badge tone="green">
          {data.agents.filter((agent) => agent.active).length} enabled
        </Badge>
      </div>
      {notice && (
        <p className="ln-manage-notice" role="status">
          <Icon name="check" size={16} />
          {notice}
        </p>
      )}
      <AgentGenerationGuide />
      {importing && (
        <AgentImportPanel
          key={importing === "new" ? "new" : importing.id}
          existing={importing === "new" ? undefined : importing}
          agents={data.agents}
          onCancel={() => setImporting(null)}
          onSave={(name, configuration) => {
            const existing = importing === "new" ? undefined : importing;
            onChange((previous) => ({
              ...previous,
              agents: existing
                ? previous.agents.map((agent) =>
                    agent.id === existing.id
                      ? {
                          ...agent,
                          name,
                          initials: initials(name),
                          configuration,
                        }
                      : agent,
                  )
                : [
                    ...previous.agents,
                    {
                      id: makeId(),
                      name,
                      initials: initials(name),
                      role: configuration.document.title,
                      active: false,
                      languages: [agentLanguage(configuration.document.lang)],
                      handoff:
                        "Offer the assigned advisor when the customer requests human help.",
                      configuration,
                    },
                  ],
            }));
            setNotice(
              existing
                ? `${name} JSON configuration replaced. Campaign assignments are preserved.`
                : `${name} saved with its JSON configuration. Enable it for demo campaign selection.`,
            );
            setImporting(null);
          }}
        />
      )}
      {editing && (
        <form
          id="linked-agent-editor"
          tabIndex={-1}
          className="ln-panel ln-manage-editor"
          onSubmit={(event) => {
            event.preventDefault();
            if (!editing.name.trim() || !editing.languages.length) return;
            onChange((previous) => ({
              ...previous,
              agents: previous.agents.map((agent) =>
                agent.id === editing.id
                  ? { ...editing, name: editing.name.trim() }
                  : agent,
              ),
            }));
            setNotice(`${editing.name} configuration saved.`);
            setEditing(null);
          }}
        >
          <div className="ln-title-row">
            <h2>Configure {editing.name}</h2>
            <button
              type="button"
              className="ln-button-ghost"
              onClick={() => setEditing(null)}
              aria-label="Close agent configuration"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <div className="ln-form-grid">
            <label className="ln-field">
              <span>Agent name</span>
              <input
                required
                value={editing.name}
                onChange={(event) =>
                  setEditing({ ...editing, name: event.target.value })
                }
              />
            </label>
            <label className="ln-field">
              <span>Human handoff rule</span>
              <textarea
                required
                rows={2}
                value={editing.handoff}
                onChange={(event) =>
                  setEditing({ ...editing, handoff: event.target.value })
                }
              />
            </label>
          </div>
          <label className="ln-field">
            <span>Role and focus</span>
            <input
              required
              value={editing.role}
              onChange={(event) =>
                setEditing({ ...editing, role: event.target.value })
              }
            />
          </label>
          <fieldset className="ln-manage-language-options">
            <legend>Languages</legend>
            {[...new Set([...languages, ...editing.languages])].map(
              (language) => (
                <label className="ln-manage-checkbox" key={language}>
                  <input
                    type="checkbox"
                    checked={editing.languages.includes(language)}
                    onChange={(event) =>
                      setEditing({
                        ...editing,
                        languages: event.target.checked
                          ? [...editing.languages, language]
                          : editing.languages.filter(
                              (item) => item !== language,
                            ),
                      })
                    }
                  />
                  <span>{language}</span>
                </label>
              ),
            )}
          </fieldset>
          {!editing.languages.length && (
            <p className="ln-manage-error">Select at least one language.</p>
          )}
          <div className="ln-agent-attachment">
            <div className="ln-agent-attachment-heading">
              <h3>Agent JSON configuration</h3>
              <div className="ln-agent-actions">
                {editing.configuration && (
                  <button
                    type="button"
                    className="ln-button-secondary"
                    onClick={() => {
                      if (editing.configuration)
                        downloadAgentFile(
                          serializeAgentDocument(
                            editing.configuration.document,
                          ),
                          editing.configuration.fileName,
                        );
                    }}
                  >
                    <Icon name="download" size={15} />
                    Download JSON
                  </button>
                )}
                <button
                  type="button"
                  className="ln-button-secondary"
                  onClick={() => {
                    const saved = data.agents.find(
                      (agent) => agent.id === editing.id,
                    );
                    if (saved) setImporting(saved);
                    setEditing(null);
                    setNotice("");
                  }}
                >
                  <Icon name="upload" size={15} />
                  {editing.configuration ? "Replace JSON" : "Upload JSON"}
                </button>
              </div>
            </div>
            {editing.configuration ? (
              <>
                <p className="ln-agent-file-meta">
                  {editing.configuration.fileName} · Import{" "}
                  {editing.configuration.revision} ·{" "}
                  {new Date(
                    editing.configuration.importedAt,
                  ).toLocaleDateString("en-IN")}
                </p>
                <AgentJsonPreview document={editing.configuration.document} />
                <p className="ln-muted">
                  The uploaded file defines the agent’s instructions and
                  conversation. Profile settings above label this agent in the
                  workspace.
                </p>
              </>
            ) : (
              <p className="ln-muted">
                Attach the complete JSON generated in ChatGPT to define this
                agent’s instructions and conversation steps.
              </p>
            )}
          </div>
          <div className="ln-manage-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => setEditing(null)}
            >
              Cancel
            </button>
            <button
              className="ln-button"
              disabled={!editing.name.trim() || !editing.languages.length}
            >
              Save configuration
            </button>
          </div>
        </form>
      )}
      <div className="ln-manage-agent-grid">
        {data.agents.map((agent) => (
          <article className="ln-panel ln-manage-agent-card" key={agent.id}>
            <div className="ln-manage-card-heading">
              <div className="ln-manage-agent-symbol">
                <Icon name="bot" size={26} />
              </div>
              <button
                className={`ln-manage-toggle ${agent.active ? "is-active" : ""}`}
                role="switch"
                aria-checked={agent.active}
                aria-label={`${agent.active ? "Disable" : "Enable"} ${agent.name}`}
                onClick={() => {
                  onChange((previous) => ({
                    ...previous,
                    agents: previous.agents.map((item) =>
                      item.id === agent.id
                        ? { ...item, active: !item.active }
                        : item,
                    ),
                  }));
                  setNotice(
                    `${agent.name} ${agent.active ? "disabled" : "enabled"} in demo settings.`,
                  );
                }}
              >
                <span />
              </button>
            </div>
            <div className="ln-manage-agent-title">
              <h2>{agent.name}</h2>
              <span
                className={`ln-manage-status-dot ${agent.active ? "is-active" : ""}`}
              />
              <span className="ln-muted">
                {agent.active ? "Enabled" : "Disabled"}
              </span>
            </div>
            <p className="ln-muted ln-manage-agent-role">{agent.role}</p>
            <div className="ln-manage-chip-row">
              {agent.languages.map((language) => (
                <Badge key={language}>{language}</Badge>
              ))}
            </div>
            <div className="ln-manage-agent-handoff">
              <span className="ln-muted">Human handoff</span>
              <p>{agent.handoff}</p>
            </div>
            {agent.configuration && (
              <div className="ln-agent-card-file">
                <Icon name="file" size={17} />
                <span>
                  {agent.configuration.fileName}
                  <small>
                    {agent.configuration.document.flow.nodes.length} steps ·
                    File v{agent.configuration.document.version} · Import{" "}
                    {agent.configuration.revision}
                  </small>
                </span>
              </div>
            )}
            <div className="ln-manage-agent-footer">
              <span className="ln-muted">
                {
                  data.campaigns.filter(
                    (campaign) => campaign.agentId === agent.id,
                  ).length
                }{" "}
                campaigns
              </span>
              <button
                className="ln-button-secondary"
                onClick={() => {
                  setEditing({ ...agent, languages: [...agent.languages] });
                  setImporting(null);
                  setNotice("");
                }}
              >
                Configure <Icon name="arrow-right" size={15} />
              </button>
            </div>
          </article>
        ))}
      </div>
      {!data.agents.length && (
        <EmptyState
          title="No AI agents configured"
          description="Create an agent by uploading the JSON you generated in ChatGPT."
        />
      )}
    </div>
  );
}

function TemplatesPage({ data, onChange, onNavigate }: WorkspacePageProps) {
  const workspace = useWorkspaceActions();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("All statuses");
  const [language, setLanguage] = useState("All languages");
  const [selectedId, setSelectedId] = useState<string | null>(
    data.templates[0]?.id ?? null,
  );
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState({
    name: "",
    language: "English",
    category: "Marketing" as MessageTemplate["category"],
    body: "",
  });
  useLinkedEntitySelection(
    "Templates",
    "template",
    data.templates,
    (template) => {
      setSelectedId(template.id);
      setSearch("");
      setStatus("All statuses");
      setLanguage("All languages");
      setCreating(false);
      setNotice("");
    },
    "linked-template-preview",
  );
  const availableLanguages = [
    ...new Set(data.templates.map((template) => template.language)),
  ];
  const templates = data.templates.filter(
    (template) =>
      (status === "All statuses" || template.status === status) &&
      (language === "All languages" || template.language === language) &&
      `${template.name} ${template.body}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const selected = data.templates.find(
    (template) => template.id === selectedId,
  );
  const duplicate = data.templates.some(
    (template) =>
      template.name.toLowerCase() === draft.name.trim().toLowerCase() &&
      template.language === draft.language,
  );
  return (
    <div className="ln-manage-page">
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Message templates"
        description="A thoughtful first message, in your customer’s language."
        action={
          <button
            className="ln-button"
            onClick={() => {
              setCreating(true);
              setNotice("");
            }}
          >
            <Icon name="plus" size={17} />
            Create template
          </button>
        }
      />
      <div className="ln-manage-stats">
        <div>
          <strong>{data.templates.length}</strong>
          <span>Total templates</span>
        </div>
        <div>
          <strong>
            {
              data.templates.filter(
                (template) => template.status === "Approved",
              ).length
            }
          </strong>
          <span>Ready to use</span>
        </div>
        <div>
          <strong>
            {
              data.templates.filter((template) => template.status === "Draft")
                .length
            }
          </strong>
          <span>Drafts</span>
        </div>
        <div>
          <strong>{availableLanguages.length}</strong>
          <span>Languages</span>
        </div>
      </div>
      {notice && (
        <p className="ln-manage-notice" role="status">
          <Icon name="check" size={16} />
          {notice}
        </p>
      )}
      {creating && (
        <form
          className="ln-panel ln-manage-editor"
          onSubmit={(event) => {
            event.preventDefault();
            if (duplicate || !draft.name.trim() || !draft.body.trim()) return;
            const template: MessageTemplate = {
              ...draft,
              id: makeId(),
              name: draft.name.trim(),
              body: draft.body.trim(),
              status: "Draft",
            };
            onChange((previous) => ({
              ...previous,
              templates: [...previous.templates, template],
            }));
            setSelectedId(template.id);
            setCreating(false);
            setDraft({
              name: "",
              language: "English",
              category: "Marketing",
              body: "",
            });
            setSearch("");
            setStatus("All statuses");
            setLanguage("All languages");
            setNotice(
              "Template saved as a draft. Meta approval requires a connected WhatsApp account.",
            );
          }}
        >
          <div className="ln-title-row">
            <h2>Create a template</h2>
            <Badge tone="orange">Draft</Badge>
          </div>
          <div className="ln-form-grid">
            <label className="ln-field">
              <span>Template name</span>
              <input
                required
                placeholder="home_loan_introduction"
                value={draft.name}
                onChange={(event) =>
                  setDraft({ ...draft, name: event.target.value })
                }
              />
            </label>
            <label className="ln-field">
              <span>Language</span>
              <select
                value={draft.language}
                onChange={(event) =>
                  setDraft({ ...draft, language: event.target.value })
                }
              >
                {languages.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="ln-field">
              <span>Category</span>
              <select
                value={draft.category}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    category: event.target.value as MessageTemplate["category"],
                  })
                }
              >
                <option>Marketing</option>
                <option>Utility</option>
              </select>
            </label>
          </div>
          <label className="ln-field">
            <span>Message body</span>
            <textarea
              aria-label="Message body"
              required
              rows={5}
              maxLength={1024}
              placeholder="Hi {{name}}, thank you for your interest in a {{loan_type}}..."
              value={draft.body}
              onChange={(event) =>
                setDraft({ ...draft, body: event.target.value })
              }
            />
            <small className="ln-muted">
              Use {"{{name}}"} and {"{{loan_type}}"} for customer and loan
              details. {draft.body.length}/1,024 characters.
            </small>
          </label>
          {duplicate && (
            <p className="ln-manage-error">
              A template with this name and language already exists.
            </p>
          )}
          <div className="ln-manage-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
            <button
              className="ln-button"
              disabled={duplicate || !draft.name.trim() || !draft.body.trim()}
            >
              Save draft
            </button>
          </div>
        </form>
      )}
      <div className="ln-toolbar">
        <FilterSearch
          value={search}
          onChange={setSearch}
          placeholder="Search templates..."
        />
        <div className="ln-manage-filter-group">
          <label className="ln-field ln-manage-filter">
            <span className="ln-sr-only">Template status</span>
            <select
              value={status}
              onChange={(event) => setStatus(event.target.value)}
            >
              <option>All statuses</option>
              <option value="Approved">Ready to use</option>
              <option>Draft</option>
            </select>
          </label>
          <label className="ln-field ln-manage-filter">
            <span className="ln-sr-only">Template language</span>
            <select
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
            >
              <option>All languages</option>
              {availableLanguages.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <div className="ln-manage-template-layout">
        <div className="ln-panel ln-manage-template-list">
          <div className="ln-manage-list-heading">
            <strong>Your templates</strong>
            <span className="ln-muted">{templates.length} results</span>
          </div>
          {templates.map((template) => (
            <button
              key={template.id}
              className={`ln-manage-template-row ${selectedId === template.id ? "is-selected" : ""}`}
              onClick={() => setSelectedId(template.id)}
            >
              <div className="ln-manage-template-icon">
                <Icon name="file-text" size={21} />
              </div>
              <div className="ln-manage-template-copy">
                <strong>{template.name.replaceAll("_", " ")}</strong>
                <p>{template.body}</p>
                <span>
                  {template.language} <i>·</i> {template.category}
                </span>
              </div>
              <Badge
                tone={template.status === "Approved" ? "green" : "neutral"}
              >
                {templateStatusLabel(template)}
              </Badge>
            </button>
          ))}
          {!templates.length && (
            <EmptyState
              title="No matching templates"
              description="Try a different search, status, or language."
              action={
                <button
                  className="ln-button-secondary"
                  onClick={() => {
                    setSearch("");
                    setStatus("All statuses");
                    setLanguage("All languages");
                  }}
                >
                  Clear filters
                </button>
              }
            />
          )}
        </div>
        <aside
          id="linked-template-preview"
          tabIndex={-1}
          className="ln-panel ln-manage-template-preview"
        >
          <div className="ln-manage-list-heading">
            <strong>Message preview</strong>
            <Icon name="message-circle" size={18} />
          </div>
          {selected ? (
            <>
              <div className="ln-manage-phone">
                <div className="ln-manage-phone-header">
                  <img
                    className="ln-manage-phone-logo"
                    src="/durbash-icon.png"
                    alt=""
                    width={31}
                    height={31}
                  />
                  <div>
                    <strong>Your loan agency</strong>
                    <span>WhatsApp Business</span>
                  </div>
                </div>
                <div className="ln-manage-phone-body">
                  <span className="ln-manage-phone-date">TEMPLATE PREVIEW</span>
                  <div className="ln-manage-chat-bubble">
                    {selected.body}
                    <span>
                      10:30 <span aria-label="Read">✓✓</span>
                    </span>
                  </div>
                </div>
              </div>
              <div className="ln-manage-preview-details">
                <div>
                  <span className="ln-muted">Template</span>
                  <strong>{selected.name}</strong>
                </div>
                <div>
                  <span className="ln-muted">Language</span>
                  <strong>{selected.language}</strong>
                </div>
                <div>
                  <span className="ln-muted">Status</span>
                  <Badge
                    tone={selected.status === "Approved" ? "green" : "neutral"}
                  >
                    {templateStatusLabel(selected)}
                  </Badge>
                </div>
              </div>
              <p className="ln-manage-small-note">
                {isSimulatorTemplate(selected)
                  ? "Whap simulator only. This template has no Meta approval and is not approved for real WhatsApp outreach."
                  : "Real WhatsApp templates require Meta review. The local simulator does not provide Meta approval."}
              </p>
              {selected.status === "Draft" &&
                workspace?.capabilities?.channel === "whap" && (
                  <button
                    className="ln-button-secondary"
                    onClick={() => {
                      onChange((current) => ({
                        ...current,
                        templates: current.templates.map((item) =>
                          item.id === selected.id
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
                        "Template is ready for Whap simulation only. No Meta approval was requested or granted.",
                      );
                    }}
                  >
                    Enable for simulator
                  </button>
                )}
              {selected.status === "Approved" && (
                <button
                  className="ln-button-secondary ln-manage-card-action"
                  onClick={() => onNavigate("Campaigns")}
                >
                  Go to campaigns <Icon name="arrow-right" size={15} />
                </button>
              )}
            </>
          ) : (
            <EmptyState
              title="Select a template"
              description="Choose a template to preview its WhatsApp message."
            />
          )}
        </aside>
      </div>
    </div>
  );
}

function LibraryPage({ data, onChange, onNavigate }: WorkspacePageProps) {
  const workspace = useWorkspaceActions();
  return workspace ? (
    <ConnectedLibraryPage
      data={data}
      onChange={onChange}
      onNavigate={onNavigate}
      onOpenContact={() => undefined}
    />
  ) : (
    <DemoLibraryPage
      data={data}
      onChange={onChange}
      onNavigate={onNavigate}
      onOpenContact={() => undefined}
    />
  );
}

function DemoLibraryPage({ data, onChange, onNavigate }: WorkspacePageProps) {
  const [search, setSearch] = useState("");
  const [product, setProduct] = useState("All loan products");
  const [purpose, setPurpose] = useState("All purposes");
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [fileName, setFileName] = useState("");
  const [draft, setDraft] = useState({
    name: "",
    product: "All products" as LibraryDocument["product"],
    purpose: "Customer handout" as LibraryDocument["purpose"],
    size: "Reference",
  });
  useLinkedEntitySelection(
    "Library",
    "document",
    data.documents,
    (document) => {
      setSelectedId(document.id);
      setSearch("");
      setProduct("All loan products");
      setPurpose("All purposes");
      setCreating(false);
      setNotice("");
    },
    "linked-document-details",
  );
  const documents = data.documents.filter(
    (document) =>
      document.name.toLowerCase().includes(search.toLowerCase()) &&
      (product === "All loan products" || document.product === product) &&
      (purpose === "All purposes" || document.purpose === purpose),
  );
  const selected = data.documents.find(
    (document) => document.id === selectedId,
  );
  return (
    <div className="ln-manage-page">
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Document library"
        description="One place for the resources your team shares and trusts."
        action={
          <button
            className="ln-button"
            onClick={() => {
              setCreating(true);
              setNotice("");
            }}
          >
            <Icon name="plus" size={17} />
            Add document
          </button>
        }
      />
      <div className="ln-manage-banner">
        <div className="ln-manage-product-icon">
          <Icon name="folder" size={22} />
        </div>
        <div>
          <strong>Shared product documents</strong>
          <p>
            Organize brochures, checklists, and agent references. Keep private
            applicant documents with their loan application.
          </p>
        </div>
        <Badge>{data.documents.length} documents</Badge>
        <button
          className="ln-button-secondary"
          onClick={() => onNavigate("Database")}
        >
          Knowledge database <Icon name="arrow-up-right" size={14} />
        </button>
      </div>
      {notice && (
        <p className="ln-manage-notice" role="status">
          <Icon name="check" size={16} />
          {notice}
        </p>
      )}
      {creating && (
        <form
          className="ln-panel ln-manage-editor"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft.name.trim()) return;
            const document: LibraryDocument = {
              ...draft,
              name: draft.name.trim(),
              id: makeId(),
              updatedAt: new Date().toISOString().slice(0, 10),
            };
            onChange((previous) => ({
              ...previous,
              documents: [...previous.documents, document],
            }));
            setCreating(false);
            setSelectedId(document.id);
            setDraft({
              name: "",
              product: "All products",
              purpose: "Customer handout",
              size: "Reference",
            });
            setFileName("");
            setSearch("");
            setProduct("All loan products");
            setPurpose("All purposes");
            setNotice(
              "Document metadata added to the demo library. File contents were not stored or uploaded.",
            );
          }}
        >
          <div className="ln-title-row">
            <h2>Add a shared document</h2>
            <Badge tone="orange">Demo</Badge>
          </div>
          <p className="ln-muted">
            This demo saves document metadata only. Selected file contents are
            not read, stored, or sent. Do not select private customer files.
          </p>
          <label className="ln-manage-upload">
            <Icon name="upload" size={24} />
            <strong>{fileName || "Choose a product document"}</strong>
            <span>Optional · PDF, images, Word, or text</span>
            <input
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.txt"
              aria-label="Choose shared product document metadata"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) {
                  setFileName(file.name);
                  setDraft({
                    ...draft,
                    name: file.name,
                    size:
                      file.size >= 1048576
                        ? `${(file.size / 1048576).toFixed(1)} MB`
                        : `${Math.max(1, Math.round(file.size / 1024))} KB`,
                  });
                }
              }}
            />
          </label>
          <div className="ln-form-grid">
            <label className="ln-field">
              <span>Document name</span>
              <input
                required
                value={draft.name}
                placeholder="Home loan document checklist.pdf"
                onChange={(event) =>
                  setDraft({ ...draft, name: event.target.value })
                }
              />
            </label>
            <label className="ln-field">
              <span>Loan product</span>
              <select
                value={draft.product}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    product: event.target.value as LibraryDocument["product"],
                  })
                }
              >
                <option>All products</option>
                {loanProducts.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="ln-field">
              <span>Purpose</span>
              <select
                value={draft.purpose}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    purpose: event.target.value as LibraryDocument["purpose"],
                  })
                }
              >
                <option>Customer handout</option>
                <option>Agent reference</option>
              </select>
            </label>
          </div>
          <div className="ln-manage-form-actions">
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
            <button className="ln-button" disabled={!draft.name.trim()}>
              Add to library
            </button>
          </div>
        </form>
      )}
      <div className="ln-toolbar">
        <FilterSearch
          value={search}
          onChange={setSearch}
          placeholder="Search documents..."
        />
        <div className="ln-manage-filter-group">
          <label className="ln-field ln-manage-filter">
            <span className="ln-sr-only">Document loan product</span>
            <select
              value={product}
              onChange={(event) => setProduct(event.target.value)}
            >
              <option>All loan products</option>
              <option>All products</option>
              {loanProducts.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <label className="ln-field ln-manage-filter">
            <span className="ln-sr-only">Document purpose</span>
            <select
              value={purpose}
              onChange={(event) => setPurpose(event.target.value)}
            >
              <option>All purposes</option>
              <option>Customer handout</option>
              <option>Agent reference</option>
            </select>
          </label>
        </div>
      </div>
      <div className="ln-panel ln-table-wrap">
        <table className="ln-table ln-manage-doc-table">
          <thead>
            <tr>
              <th>Document name</th>
              <th>Loan product</th>
              <th>Purpose</th>
              <th>Size</th>
              <th>Updated</th>
              <th>
                <span className="ln-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {documents.map((document) => (
              <tr key={document.id}>
                <td>
                  <button
                    className="ln-manage-document-name"
                    onClick={() => setSelectedId(document.id)}
                  >
                    <span className="ln-manage-file-icon">
                      <Icon name="file-text" size={19} />
                    </span>
                    <strong>{document.name}</strong>
                  </button>
                </td>
                <td>{document.product}</td>
                <td>
                  <Badge
                    tone={
                      document.purpose === "Customer handout"
                        ? "orange"
                        : "blue"
                    }
                  >
                    {document.purpose}
                  </Badge>
                </td>
                <td className="ln-muted">{document.size}</td>
                <td className="ln-muted">
                  {new Date(
                    `${document.updatedAt.slice(0, 10)}T12:00:00`,
                  ).toLocaleDateString("en-IN", {
                    day: "numeric",
                    month: "short",
                  })}
                </td>
                <td>
                  <button
                    className="ln-button-ghost"
                    onClick={() => setSelectedId(document.id)}
                    aria-label={`View ${document.name} details`}
                  >
                    <Icon name="arrow-right" size={17} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!documents.length && (
          <EmptyState
            title="No matching documents"
            description="Try another search or filter, or add a shared document."
            action={
              <button
                className="ln-button-secondary"
                onClick={() => {
                  setSearch("");
                  setProduct("All loan products");
                  setPurpose("All purposes");
                }}
              >
                Clear filters
              </button>
            }
          />
        )}
      </div>
      {selected && (
        <section
          id="linked-document-details"
          tabIndex={-1}
          className="ln-panel ln-manage-document-details"
        >
          <div className="ln-title-row">
            <div className="ln-manage-doc-detail-title">
              <div className="ln-manage-file-icon">
                <Icon name="file-text" size={23} />
              </div>
              <div>
                <span className="ln-manage-kicker">DOCUMENT DETAILS</span>
                <h2>{selected.name}</h2>
              </div>
            </div>
            <button
              className="ln-button-ghost"
              onClick={() => setSelectedId(null)}
              aria-label="Close document details"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <div className="ln-manage-detail-grid">
            <div>
              <span className="ln-muted">Loan product</span>
              <strong>{selected.product}</strong>
            </div>
            <div>
              <span className="ln-muted">Purpose</span>
              <strong>{selected.purpose}</strong>
            </div>
            <div>
              <span className="ln-muted">Referenced by</span>
              <strong>
                {
                  data.campaigns.filter((campaign) =>
                    campaign.documentIds.includes(selected.id),
                  ).length
                }{" "}
                campaigns
              </strong>
            </div>
          </div>
          <p className="ln-manage-small-note">
            Metadata preview. This demo does not store file contents or provide
            downloads.{" "}
            {selected.purpose === "Agent reference"
              ? "This resource is intended for the agency team."
              : "This resource is intended to be shared with customers."}
          </p>
        </section>
      )}
    </div>
  );
}

function InsightsPage({ data, onNavigate, onOpenContact }: WorkspacePageProps) {
  const openTasks = data.tasks.filter((task) => !task.completed);
  const openApplications = data.applications.filter(
    (application) => !["Disbursed", "Closed"].includes(application.stage),
  );
  const missingDocuments = openApplications.filter((application) =>
    application.documents.some((document) => !document.received),
  );
  const summaries = useMessageSummaries();
  const pendingReplies = useMemo(
    () =>
      [...summaries.values()]
        .flatMap((summary) =>
          summary.latestMessage?.direction === "inbound"
            ? [summary.latestMessage]
            : [],
        )
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    [summaries],
  );
  const followUps = openTasks.filter((task) => task.kind === "Follow-up");
  const optedOut = data.contacts.filter(
    (contact) => contact.consent !== "Opted in",
  ).length;
  const observationCards = [
    {
      title: "Conversations awaiting a reply",
      count: pendingReplies.length,
      description:
        "The latest customer message is unanswered. Start with the oldest conversation.",
      icon: "message-circle",
      action: "Open inbox",
      page: "Inbox" as Page,
      tone: "orange",
    },
    {
      title: "Applications missing documents",
      count: missingDocuments.length,
      description:
        "An incomplete document checklist is holding these active applications back.",
      icon: "file-text",
      action: "Review applications",
      page: "CRM" as Page,
      tone: "blue",
    },
    {
      title: "Follow-ups on your worklist",
      count: followUps.length,
      description:
        "Open follow-up tasks are ready for a human agent to review and complete.",
      icon: "calendar",
      action: "Go to daily work",
      page: "Daily work" as Page,
      tone: "green",
    },
  ];
  return (
    <div className="ln-manage-page">
      <PageHeader
        eyebrow="WORKSPACE INTELLIGENCE"
        title="AI Insights"
        description="Know where your team’s attention can make a difference."
        action={
          <Badge tone="orange">
            <Icon name="sparkles" size={13} />
            Workspace observations
          </Badge>
        }
      />
      <div className="ln-manage-insight-intro">
        <div className="ln-manage-product-icon">
          <Icon name="sparkles" size={25} />
        </div>
        <div>
          <span className="ln-manage-kicker">YOUR OPERATIONAL SNAPSHOT</span>
          <h2>
            {pendingReplies.length + missingDocuments.length + followUps.length
              ? "A few clear opportunities to move things forward."
              : "Your current worklist is looking clear."}
          </h2>
          <p>
            Based on the applications, messages, and tasks saved in this
            workspace. Counts update as your team works.
          </p>
        </div>
      </div>
      <div className="ln-manage-observation-grid">
        {observationCards.map((card) => (
          <article className="ln-panel ln-manage-observation" key={card.title}>
            <div className="ln-manage-card-heading">
              <div className={`ln-manage-insight-icon ${card.tone}`}>
                <Icon name={card.icon} size={21} />
              </div>
              <span className="ln-manage-observation-count">{card.count}</span>
            </div>
            <h2>{card.title}</h2>
            <p className="ln-muted">{card.description}</p>
            <button
              className="ln-manage-text-button"
              onClick={() => onNavigate(card.page)}
            >
              {card.action}
              <Icon name="arrow-right" size={16} />
            </button>
          </article>
        ))}
      </div>
      <div className="ln-manage-insight-columns">
        <section className="ln-panel">
          <div className="ln-manage-list-heading">
            <div>
              <h2>Conversations to pick up</h2>
              <span className="ln-muted">Oldest unanswered messages first</span>
            </div>
            <Badge tone="orange">{pendingReplies.length}</Badge>
          </div>
          {pendingReplies.slice(0, 5).map((message) => {
            const contact = data.contacts.find(
              (item) => item.id === message.contactId,
            );
            if (!contact) return null;
            return (
              <button
                className="ln-manage-contact-row"
                key={message.id}
                onClick={() => onOpenContact(contact.id)}
              >
                <Avatar name={contact.name} />
                <div>
                  <strong>{contact.name}</strong>
                  <p>{message.text}</p>
                </div>
                <Icon name="arrow-right" size={17} />
              </button>
            );
          })}
          {!pendingReplies.length && (
            <EmptyState
              title="No unanswered customer messages"
              description="The latest messages in your saved conversations are up to date."
            />
          )}
        </section>
        <section className="ln-panel">
          <div className="ln-manage-list-heading">
            <div>
              <h2>Document gaps by product</h2>
              <span className="ln-muted">
                Active applications with missing items
              </span>
            </div>
            <Icon name="file-text" size={20} />
          </div>
          <div className="ln-manage-product-bars">
            {loanProducts.map((product) => {
              const count = missingDocuments.filter(
                (application) => application.product === product,
              ).length;
              const productApplications = openApplications.filter(
                (application) => application.product === product,
              ).length;
              return (
                <div className="ln-manage-product-bar" key={product}>
                  <div>
                    <span>{product}</span>
                    <strong>
                      {count}
                      <small> / {productApplications}</small>
                    </strong>
                  </div>
                  <div className="ln-manage-bar-track">
                    <span
                      style={{
                        width: `${productApplications ? (count / productApplications) * 100 : 0}%`,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <div className="ln-manage-panel-footer">
            <button
              className="ln-manage-text-button"
              onClick={() => onNavigate("CRM")}
            >
              Review customer applications
              <Icon name="arrow-right" size={16} />
            </button>
          </div>
        </section>
      </div>
      <section className="ln-panel ln-manage-consent-observation">
        <div className="ln-manage-product-icon">
          <Icon name="shield" size={22} />
        </div>
        <div>
          <h2>
            {optedOut} {optedOut === 1 ? "contact needs" : "contacts need"} an
            opt-in check
          </h2>
          <p className="ln-muted">
            These contacts have unknown or opted-out consent in CRM. Review
            their records before adding them to a campaign audience.
          </p>
        </div>
        <button
          className="ln-button-secondary"
          onClick={() => onNavigate("CRM")}
        >
          Review in CRM
          <Icon name="arrow-right" size={15} />
        </button>
      </section>
      <p className="ln-manage-small-note">
        These are deterministic operational observations from workspace records.
        They do not assess creditworthiness, predict loan approval, or make
        lending decisions.
      </p>
    </div>
  );
}

export function ManagePage(props: WorkspacePageProps & { page: Page }) {
  switch (props.page) {
    case "Funnels":
      return <FunnelsPage {...props} />;
    case "AI Agents":
      return <AgentsPage {...props} />;
    case "Templates":
      return <TemplatesPage {...props} />;
    case "Library":
      return <LibraryPage {...props} />;
    case "AI Insights":
      return <InsightsPage {...props} />;
    default:
      return null;
  }
}
