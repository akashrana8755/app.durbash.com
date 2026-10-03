import { templateLanguageLabel } from "./template-language";
import { useEffect, useRef, useState } from "react";
import type {
  ApplicationStage,
  FollowUpStep,
  Funnel,
  MessageTemplate,
  StageFollowUp,
} from "./types";
import { makeId } from "./types";
import { Badge, Icon } from "./ui";
import { validateFollowUp } from "./followups";
import { templateStatusLabel } from "./template-status";
import "./FollowUpEditor.css";

const weekDays = [
  { value: 1, short: "Mon", name: "Monday" },
  { value: 2, short: "Tue", name: "Tuesday" },
  { value: 3, short: "Wed", name: "Wednesday" },
  { value: 4, short: "Thu", name: "Thursday" },
  { value: 5, short: "Fri", name: "Friday" },
  { value: 6, short: "Sat", name: "Saturday" },
  { value: 0, short: "Sun", name: "Sunday" },
];

function newStep(templates: MessageTemplate[], delay: number): FollowUpStep {
  const template =
    templates.find(
      (item) => item.status === "Approved" && item.category === "Utility",
    ) ?? templates.find((item) => item.status === "Approved");
  return {
    id: makeId(),
    templateId: template?.id ?? "",
    language: template?.language ?? "English",
    delay,
    unit: "hours",
  };
}

function initialConfiguration(templates: MessageTemplate[]): StageFollowUp {
  return {
    enabled: false,
    steps: [0, 24, 48].map((delay) => newStep(templates, delay)),
    sendingWindow: {
      start: "10:00",
      end: "18:00",
      days: [1, 2, 3, 4, 5, 6],
    },
    afterLast: { action: "task", delay: 48, unit: "hours" },
  };
}

function delayLabel(delay: number, unit: "hours" | "days") {
  return `${delay} ${delay === 1 ? unit.slice(0, -1) : unit}`;
}

export function FollowUpEditor({
  funnel,
  initialStage,
  templates,
  onSave,
  onPreview,
  onClose,
}: {
  funnel: Funnel;
  initialStage: ApplicationStage;
  templates: MessageTemplate[];
  onSave: (
    stage: ApplicationStage,
    config: StageFollowUp,
    changes?: Partial<Record<ApplicationStage, StageFollowUp>>,
  ) => void;
  onPreview?: (stage: ApplicationStage, config: StageFollowUp) => void;
  onClose: () => void;
}) {
  const editorRef = useRef<HTMLElement>(null);
  const [stage, setStage] = useState(initialStage);
  const [dirtyStages, setDirtyStages] = useState<Set<ApplicationStage>>(
    new Set(),
  );
  const [drafts, setDrafts] = useState<
    Partial<Record<ApplicationStage, StageFollowUp>>
  >(() =>
    Object.fromEntries(
      funnel.stages.map((item) => [
        item,
        structuredClone(
          funnel.followUps?.[item] ?? initialConfiguration(templates),
        ),
      ]),
    ),
  );
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [savedStage, setSavedStage] = useState<ApplicationStage | null>(null);
  const config = drafts[stage]!;
  const approvedTemplates = templates.filter(
    (item) => item.status === "Approved",
  );
  const languages = Array.from(
    new Set([
      ...approvedTemplates.map((item) => item.language),
      ...config.steps.map((item) => item.language),
    ]),
  );
  const changedStages = Array.from(new Set([...dirtyStages, stage]));
  const errors = changedStages.flatMap((item) =>
    validateFollowUp(drafts[item]!, templates).map(
      (error) => `${item}: ${error}`,
    ),
  );
  const previewStep =
    config.steps.find((step) => step.id === previewId) ?? config.steps[0];
  const previewIndex = config.steps.findIndex(
    (step) => step.id === previewStep?.id,
  );
  const previewTemplate = templates.find(
    (item) => item.id === previewStep?.templateId,
  );

  useEffect(() => {
    editorRef.current?.scrollIntoView({ block: "start", behavior: "auto" });
    editorRef.current?.focus({ preventScroll: true });
  }, []);

  function update(next: StageFollowUp) {
    setDrafts((previous) => ({ ...previous, [stage]: next }));
    setDirtyStages((previous) => new Set([...previous, stage]));
    setSavedStage(null);
  }

  function updateStep(id: string, changes: Partial<FollowUpStep>) {
    update({
      ...config,
      steps: config.steps.map((step) =>
        step.id === id ? { ...step, ...changes } : step,
      ),
    });
  }

  function moveStep(index: number, direction: -1 | 1) {
    const steps = [...config.steps];
    const target = index + direction;
    if (!steps[index] || !steps[target]) return;
    [steps[index], steps[target]] = [steps[target], steps[index]];
    update({ ...config, steps });
  }

  return (
    <section
      ref={editorRef}
      tabIndex={-1}
      className="ln-panel ln-followup-editor"
      aria-label="Stage follow-up editor"
    >
      <div className="ln-followup-heading">
        <div className="ln-followup-heading-icon">
          <Icon name="messages" size={23} />
        </div>
        <div>
          <span className="ln-manage-kicker">STAGE FOLLOW-UPS</span>
          <h2>{funnel.name}</h2>
          <p>A helpful next message, when the conversation goes quiet.</p>
        </div>
        <button
          type="button"
          className="ln-button-ghost"
          aria-label="Close follow-up editor"
          onClick={onClose}
        >
          <Icon name="x" size={19} />
        </button>
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (errors.length) return;
          onSave(
            stage,
            structuredClone(config),
            Object.fromEntries(
              changedStages.map((item) => [
                item,
                structuredClone(drafts[item]!),
              ]),
            ),
          );
          setDirtyStages(new Set());
          setSavedStage(stage);
        }}
      >
        <div className="ln-followup-stage-bar">
          <label className="ln-field">
            <span>Funnel stage</span>
            <select
              value={stage}
              onChange={(event) => {
                setStage(event.target.value as ApplicationStage);
                setPreviewId(null);
                setSavedStage(null);
              }}
            >
              {funnel.stages.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <label className="ln-followup-enable">
            <span>
              <strong>Enable stage follow-ups</strong>
              <small>
                {config.enabled
                  ? "Sequence is enabled"
                  : "Off until you enable and save"}
              </small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={config.enabled}
              aria-label="Enable stage follow-ups"
              onChange={(event) =>
                update({ ...config, enabled: event.target.checked })
              }
            />
            <span className="ln-followup-switch" aria-hidden="true" />
          </label>
        </div>

        <div className="ln-followup-layout">
          <div className="ln-followup-main">
            <div className="ln-followup-section-title">
              <div>
                <h3>Message sequence</h3>
                <p>
                  Each wait starts after the previous message is successfully
                  sent.
                </p>
              </div>
              <Badge>{config.steps.length} / 5 messages</Badge>
            </div>

            <ol className="ln-followup-steps">
              {config.steps.map((step, index) => {
                const available = approvedTemplates.filter(
                  (item) => item.language === step.language,
                );
                const selected = templates.find(
                  (item) => item.id === step.templateId,
                );
                const selectedAvailable = available.some(
                  (item) => item.id === step.templateId,
                );
                return (
                  <li
                    className={`ln-followup-step${previewStep?.id === step.id ? " is-previewed" : ""}`}
                    key={step.id}
                    aria-label={`Message ${index + 1}`}
                  >
                    <span className="ln-followup-number">{index + 1}</span>
                    <div className="ln-followup-step-content">
                      <div className="ln-followup-step-top">
                        <strong>
                          {index === 0
                            ? "Initial message"
                            : `Follow-up ${index}`}
                        </strong>
                        <div className="ln-followup-step-actions">
                          <button
                            type="button"
                            className="ln-button-ghost"
                            disabled={index === 0}
                            onClick={() => moveStep(index, -1)}
                            aria-label={`Move message ${index + 1} earlier`}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="ln-button-ghost"
                            disabled={index === config.steps.length - 1}
                            onClick={() => moveStep(index, 1)}
                            aria-label={`Move message ${index + 1} later`}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="ln-button-ghost"
                            disabled={config.steps.length === 1}
                            onClick={() =>
                              update({
                                ...config,
                                steps: config.steps.filter(
                                  (item) => item.id !== step.id,
                                ),
                              })
                            }
                            aria-label={`Remove message ${index + 1}`}
                          >
                            <Icon name="x" size={16} />
                          </button>
                        </div>
                      </div>
                      <div className="ln-followup-delay">
                        <Icon name="clock" size={16} />
                        <span>Wait</span>
                        <input
                          type="number"
                          required
                          min={index === 0 ? 0 : 1}
                          max={step.unit === "days" ? 30 : 720}
                          step={1}
                          value={Number.isNaN(step.delay) ? "" : step.delay}
                          aria-label={`Message ${index + 1} delay`}
                          onChange={(event) =>
                            updateStep(step.id, {
                              delay:
                                event.target.value === ""
                                  ? NaN
                                  : Number(event.target.value),
                            })
                          }
                        />
                        <select
                          value={step.unit}
                          aria-label={`Message ${index + 1} delay unit`}
                          onChange={(event) =>
                            updateStep(step.id, {
                              unit: event.target.value as FollowUpStep["unit"],
                            })
                          }
                        >
                          <option value="hours">hours</option>
                          <option value="days">days</option>
                        </select>
                        <small>
                          {index === 0
                            ? "after entering this stage"
                            : "without a reply"}
                        </small>
                      </div>
                      <div className="ln-followup-template-fields">
                        <label className="ln-field">
                          <span>Message template</span>
                          <select
                            value={step.templateId}
                            aria-label={`Message ${index + 1} template`}
                            onChange={(event) => {
                              const template = templates.find(
                                (item) => item.id === event.target.value,
                              );
                              updateStep(step.id, {
                                templateId: event.target.value,
                                language: template?.language ?? step.language,
                              });
                            }}
                          >
                            {!selectedAvailable && (
                              <option value={step.templateId}>
                                {selected
                                  ? `${selected.name} · unavailable`
                                  : "Select a ready template"}
                              </option>
                            )}
                            {available.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.name} · {templateStatusLabel(item)}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="ln-field">
                          <span>Language</span>
                          <select
                            value={step.language}
                            aria-label={`Message ${index + 1} language`}
                            onChange={(event) => {
                              const language = event.target.value;
                              const template = approvedTemplates.find(
                                (item) => item.language === language,
                              );
                              updateStep(step.id, {
                                language,
                                templateId: template?.id ?? "",
                              });
                            }}
                          >
                            {languages.map((language) => (
                              <option key={language} value={language}>
                                {templateLanguageLabel(language)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <div className="ln-followup-step-bottom">
                        <span>
                          {index === 0 && step.delay === 0
                            ? "At the next allowed sending time"
                            : `Send after ${delayLabel(step.delay, step.unit)}`}
                        </span>
                        <button
                          type="button"
                          className="ln-followup-preview-button"
                          aria-label={`Preview message ${index + 1}`}
                          aria-pressed={previewStep?.id === step.id}
                          onClick={() => setPreviewId(step.id)}
                        >
                          Preview <Icon name="arrow-right" size={13} />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>

            <button
              type="button"
              className="ln-followup-add"
              disabled={config.steps.length >= 5}
              onClick={() => {
                const step = newStep(templates, 48);
                update({ ...config, steps: [...config.steps, step] });
                setPreviewId(step.id);
              }}
            >
              <Icon name="plus" size={17} /> Add message
            </button>

            <div className="ln-followup-finish">
              <span className="ln-followup-finish-icon">
                <Icon name="check" size={17} />
              </span>
              <div>
                <h3>After the last message</h3>
                <p>If there is still no reply, finish the sequence.</p>
                <div className="ln-followup-finish-fields">
                  <label className="ln-field">
                    <span>Wait</span>
                    <input
                      type="number"
                      min={1}
                      max={config.afterLast.unit === "days" ? 30 : 720}
                      step={1}
                      required
                      value={
                        Number.isNaN(config.afterLast.delay)
                          ? ""
                          : config.afterLast.delay
                      }
                      aria-label="Final response wait"
                      onChange={(event) =>
                        update({
                          ...config,
                          afterLast: {
                            ...config.afterLast,
                            delay:
                              event.target.value === ""
                                ? NaN
                                : Number(event.target.value),
                          },
                        })
                      }
                    />
                  </label>
                  <label className="ln-field">
                    <span>Unit</span>
                    <select
                      value={config.afterLast.unit}
                      aria-label="Final response wait unit"
                      onChange={(event) =>
                        update({
                          ...config,
                          afterLast: {
                            ...config.afterLast,
                            unit: event.target.value as FollowUpStep["unit"],
                          },
                        })
                      }
                    >
                      <option value="hours">hours</option>
                      <option value="days">days</option>
                    </select>
                  </label>
                  <label className="ln-field">
                    <span>Then</span>
                    <select
                      value={config.afterLast.action}
                      aria-label="After final unanswered message"
                      onChange={(event) =>
                        update({
                          ...config,
                          afterLast: {
                            ...config.afterLast,
                            action: event.target
                              .value as StageFollowUp["afterLast"]["action"],
                          },
                        })
                      }
                    >
                      <option value="task">
                        Create advisor task in Daily work
                      </option>
                      <option value="stop">End the sequence</option>
                    </select>
                  </label>
                </div>
              </div>
            </div>
          </div>

          <aside
            className="ln-followup-aside"
            aria-label="Follow-up preview and settings"
          >
            <div className="ln-followup-preview">
              <div className="ln-followup-preview-title">
                <Icon name="messages" size={15} />
                <strong>Message preview</strong>
                <span>
                  {previewIndex + 1} of {config.steps.length}
                </span>
              </div>
              <div className="ln-followup-chat-head">
                <img src="/durbash-icon.png" width="34" height="34" alt="" />
                <div>
                  <strong>Durbash</strong>
                  <small>
                    WhatsApp ·{" "}
                    {previewStep
                      ? templateLanguageLabel(previewStep.language)
                      : ""}
                  </small>
                </div>
              </div>
              <div className="ln-followup-chat-body">
                <span className="ln-followup-chat-day">TEMPLATE PREVIEW</span>
                <div className="ln-followup-bubble">
                  <p>
                    {previewTemplate?.body ??
                      "Select a ready template to preview your message."}
                  </p>
                  <span>
                    10:00 <Icon name="check-check" size={14} />
                  </span>
                </div>
                <p>
                  Placeholders are filled with the customer’s application
                  details.
                </p>
              </div>
            </div>

            <section
              className="ln-followup-schedule"
              aria-label="Sending hours"
            >
              <div className="ln-followup-section-title">
                <h3>
                  <Icon name="clock" size={16} /> Sending hours
                </h3>
                <Badge>IST</Badge>
              </div>
              <p>
                Messages wait until the next allowed time. India Standard Time
                (UTC+05:30).
              </p>
              <div className="ln-followup-times">
                <label className="ln-field">
                  <span>From</span>
                  <input
                    type="time"
                    required
                    value={config.sendingWindow.start}
                    aria-label="Sending hours start"
                    onChange={(event) =>
                      update({
                        ...config,
                        sendingWindow: {
                          ...config.sendingWindow,
                          start: event.target.value,
                        },
                      })
                    }
                  />
                </label>
                <label className="ln-field">
                  <span>Until</span>
                  <input
                    type="time"
                    required
                    value={config.sendingWindow.end}
                    aria-label="Sending hours end"
                    onChange={(event) =>
                      update({
                        ...config,
                        sendingWindow: {
                          ...config.sendingWindow,
                          end: event.target.value,
                        },
                      })
                    }
                  />
                </label>
              </div>
              <div
                className="ln-followup-weekdays"
                role="group"
                aria-label="Sending days"
              >
                {weekDays.map((day) => (
                  <button
                    key={day.value}
                    type="button"
                    aria-label={`Send on ${day.name}`}
                    aria-pressed={config.sendingWindow.days.includes(day.value)}
                    onClick={() =>
                      update({
                        ...config,
                        sendingWindow: {
                          ...config.sendingWindow,
                          days: config.sendingWindow.days.includes(day.value)
                            ? config.sendingWindow.days.filter(
                                (item) => item !== day.value,
                              )
                            : [...config.sendingWindow.days, day.value],
                        },
                      })
                    }
                  >
                    {day.short}
                  </button>
                ))}
              </div>
            </section>

            <section
              className="ln-followup-rules"
              aria-label="Follow-up stopping rules"
            >
              <h3>
                <Icon name="shield" size={16} /> Always stop at the right time
              </h3>
              <ul>
                <li>
                  <Icon name="pause" size={14} />
                  <span>
                    <strong>Pause</strong> when the customer replies or an
                    advisor takes over.
                  </span>
                </li>
                <li>
                  <Icon name="check" size={15} />
                  <span>
                    <strong>Cancel</strong> when the stage changes, the required
                    action is complete, or the customer opts out.
                  </span>
                </li>
                <li>
                  <Icon name="users" size={15} />
                  <span>
                    <strong>Limit</strong> automated follow-ups to 2 per contact
                    in any 24 hours, across funnels.
                  </span>
                </li>
              </ul>
            </section>
          </aside>
        </div>

        {errors.length > 0 && (
          <div className="ln-followup-errors" role="alert">
            <strong>Check these settings before saving</strong>
            <ul>
              {errors.map((error, index) => (
                <li key={`${index}-${error}`}>{error}</li>
              ))}
            </ul>
          </div>
        )}
        {savedStage && (
          <p className="ln-manage-notice" role="status">
            <Icon name="check" size={16} />
            Follow-ups saved for {savedStage}.
          </p>
        )}
        <div className="ln-followup-footer">
          <p>
            <Icon name="info" size={15} />
            <span>
              {changedStages.length > 1
                ? `Saves changes across ${changedStages.length} stages. `
                : ""}
              Saved to this workspace. No live WhatsApp messages are sent.
            </span>
          </p>
          <div>
            <button
              type="button"
              className="ln-button-secondary"
              onClick={onClose}
            >
              Cancel
            </button>
            {onPreview && (
              <button
                type="button"
                className="ln-button-secondary"
                disabled={errors.length > 0}
                onClick={() => onPreview(stage, structuredClone(config))}
              >
                <Icon name="clock" size={16} /> Preview timing
              </button>
            )}
            <button
              type="submit"
              className="ln-button"
              disabled={errors.length > 0}
            >
              <Icon name="check" size={16} /> Save follow-ups
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
