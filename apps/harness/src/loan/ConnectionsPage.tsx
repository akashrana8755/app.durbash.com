import { templateLanguageLabel } from "./template-language";
import { useEffect, useRef, useState } from "react";
import { useStaff } from "./Staff";
import { useWorkspaceActions } from "./WorkspaceActions";
import { STAFF_ACCESS_EVENT, STAFF_SESSION } from "./staff-http";
import {
  activateWhatsappCloud,
  deactivateWhatsappCloud,
  importWhatsappCloudTemplate,
  readWhatsappCloudSettings,
  readWhatsappCloudTemplates,
  revealWhatsappVerifyToken,
  replaceWhatsappCloudSettings,
  saveWhatsappCloudSettings,
  sendWhatsappCloudTest,
  validateWhatsappCloudSettings,
  WhatsappCloudRequestError,
  type WhatsappCloudErrorCode,
  type WhatsappCloudSettings,
  type WhatsappCloudTemplate,
} from "./whatsapp-cloud-api";
import { Badge, Icon, PageHeader } from "./ui";
import "./ConnectionsPage.css";

const statusLabels = {
  loading: "Checking configuration",
  configured: "Configured",
  unconfigured: "Not configured",
  error: "Status unavailable",
};

const statusDescriptions = {
  loading:
    "Checking which messaging features are available for this workspace.",
  configured:
    "Messaging is configured. This status does not verify sender health or message delivery.",
  unconfigured:
    "A messaging sender needs to be configured on the workspace server before messages can be sent.",
  error:
    "Messaging configuration could not be checked. Try again to see the available features.",
};

export function ConnectionsPage() {
  const staff = useStaff();
  const workspace = useWorkspaceActions();
  if (staff?.session.user.role !== "OWNER") return null;

  const capabilities = workspace?.capabilities;
  const status =
    workspace?.capabilityStatus ?? (capabilities ? "configured" : "error");
  const features = [
    {
      label: "Campaign launches",
      description: "Send the first message when a campaign starts.",
      available: capabilities?.campaignLaunch,
    },
    {
      label: "Advisor replies",
      description: "Send replies from the inbox.",
      available: capabilities?.advisorSend,
    },
    {
      label: "Follow-ups",
      description: "Send scheduled follow-up messages.",
      available: capabilities?.followUps,
    },
  ];

  return (
    <div className="ln-connections-page">
      <PageHeader
        eyebrow="SETTINGS"
        title="Connections"
        description="Review messaging availability and workspace defaults."
      />
      <section
        className="ln-panel ln-connections-messaging"
        aria-labelledby="connections-messaging-heading"
      >
        <div className="ln-connections-heading">
          <div className="ln-connections-title">
            <span className="ln-connections-icon">
              <Icon name="messages" size={22} />
            </span>
            <div>
              <h2 id="connections-messaging-heading">Messaging</h2>
              <p>Sender configuration and available features</p>
            </div>
          </div>
          <span role="status">
            <Badge
              tone={
                status === "configured"
                  ? "green"
                  : status === "loading"
                    ? "neutral"
                    : "orange"
              }
            >
              {statusLabels[status]}
            </Badge>
          </span>
        </div>

        <div className="ln-connections-status">
          <p>{statusDescriptions[status]}</p>
          {status === "error" && workspace?.refreshCapabilities && (
            <button
              type="button"
              className="ln-button-secondary"
              onClick={() => void workspace.refreshCapabilities?.()}
            >
              <Icon name="refresh" size={14} />
              Retry
            </button>
          )}
        </div>

        {status === "configured" && capabilities?.channel === "whap" && (
          <div className="ln-connections-channel">
            <div>
              <span className="ln-connections-label">CHANNEL</span>
              <h3>Whap simulator</h3>
            </div>
            <p>
              {capabilities.hostedSimulator
                ? "Hosted testing for explicitly enabled fictional campaigns. Open Test with Whap from your account menu. Messages are saved in Durbash and are not sent to real WhatsApp contacts."
                : "Local testing only. Messages stay in the simulator and are not sent to real WhatsApp contacts."}
            </p>
          </div>
        )}

        {status === "configured" &&
          capabilities?.channel === "whatsapp-cloud" && (
            <div className="ln-connections-channel">
              <div>
                <span className="ln-connections-label">CHANNEL</span>
                <h3>WhatsApp Cloud API</h3>
              </div>
              <p>
                Live sending is available only for campaigns explicitly assigned
                to Cloud API below. This configuration status does not confirm
                message delivery.
              </p>
            </div>
          )}

        <dl className="ln-connections-features">
          {features.map((feature) => {
            const available = status === "configured" && feature.available;
            const label =
              status === "loading"
                ? "Checking…"
                : status === "error"
                  ? "Unknown"
                  : available
                    ? "Available"
                    : "Unavailable";
            return (
              <div key={feature.label}>
                <dt>
                  {feature.label}
                  <span>{feature.description}</span>
                </dt>
                <dd className={available ? "is-available" : undefined}>
                  {available && <Icon name="check" size={14} />}
                  {label}
                </dd>
              </div>
            );
          })}
        </dl>
      </section>

      {workspace?.token === STAFF_SESSION && (
        <WhatsappCloudConnection key={staff.session.user.principalId} />
      )}

      <section
        className="ln-panel ln-connections-defaults"
        aria-labelledby="connections-defaults-heading"
      >
        <div className="ln-connections-defaults-heading">
          <Icon name="settings" size={18} />
          <h2 id="connections-defaults-heading">Workspace defaults</h2>
        </div>
        <dl>
          <div>
            <dt>Time zone</dt>
            <dd>India Standard Time (UTC+05:30)</dd>
          </div>
          <div>
            <dt>Currency</dt>
            <dd>Indian Rupee (INR)</dd>
          </div>
        </dl>
      </section>
    </div>
  );
}

function cloudFailure(code: WhatsappCloudErrorCode | null) {
  switch (code) {
    case "INVALID_CREDENTIALS":
      return "Meta rejected the saved credentials. Check the access token and app details.";
    case "PERMISSION_DENIED":
      return "The access token needs permission to manage this WhatsApp account and send messages.";
    case "PHONE_UNAVAILABLE":
      return "The selected phone number is unavailable for this account. Check its Phone Number ID in Meta.";
    case "TEMPLATE_UNAVAILABLE":
      return "This template is not available for the saved WhatsApp account. Reload approved templates and choose again.";
    case "RATE_LIMITED":
      return "Meta's request limit was reached. Wait a moment and try again.";
    case "TIMEOUT":
      return "Meta did not respond in time. Check the status before trying again.";
    case "LIVE_DISABLED":
      return "WhatsApp Cloud requests are disabled on this server. Ask your administrator to finish setup.";
    default:
      return "Meta could not complete this request. Check the saved details and try again.";
  }
}

function WhatsappCloudConnection() {
  const workspace = useWorkspaceActions();
  const [settings, setSettings] = useState<WhatsappCloudSettings | null>(null);
  const [phoneNumberId, setPhoneNumberId] = useState("");
  const [wabaId, setWabaId] = useState("");
  const [appId, setAppId] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [verifyToken, setVerifyToken] = useState("");
  const [replacement, setReplacement] = useState<"editing" | "review" | null>(
    null,
  );
  const [templates, setTemplates] = useState<WhatsappCloudTemplate[] | null>(
    null,
  );
  const [templateId, setTemplateId] = useState("");
  const [testTemplateId, setTestTemplateId] = useState("");
  const [recipient, setRecipient] = useState("");
  const [campaignIds, setCampaignIds] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [stale, setStale] = useState(false);
  const [reload, setReload] = useState(0);
  const mounted = useRef(false);

  const acceptSettings = (value: WhatsappCloudSettings) => {
    setSettings(value);
    setPhoneNumberId(value.phoneNumberId);
    setWabaId(value.wabaId);
    setAppId(value.appId);
    setCampaignIds([...value.campaignIds]);
  };

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    const discardSecrets = () => {
      setAccessToken("");
      setAppSecret("");
      setVerifyToken("");
    };
    const accessChanged = () => {
      discardSecrets();
      mounted.current = false;
      setStale(true);
    };
    window.addEventListener(STAFF_ACCESS_EVENT, accessChanged);
    discardSecrets();
    setBusy("loading");
    setError("");
    setNotice("");
    setStale(false);
    setReplacement(null);
    setTemplates(null);
    setTemplateId("");
    setTestTemplateId("");
    void readWhatsappCloudSettings(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && mounted.current)
          acceptSettings(value);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || !mounted.current) return;
        setSettings(null);
        setError(
          caught instanceof Error
            ? caught.message
            : "WhatsApp Cloud settings could not be loaded.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted && mounted.current) setBusy(null);
      });
    return () => {
      mounted.current = false;
      controller.abort();
      window.removeEventListener(STAFF_ACCESS_EVENT, accessChanged);
      // Credentials and revealed verification tokens exist only in this component.
    };
  }, [reload]);

  const changed = Boolean(
    settings &&
    (phoneNumberId !== settings.phoneNumberId ||
      wabaId !== settings.wabaId ||
      appId !== settings.appId ||
      accessToken.trim() ||
      appSecret.trim()),
  );
  const saved = Boolean(
    settings?.tokenLast4 &&
    settings.hasAppSecret &&
    settings.phoneNumberId &&
    settings.wabaId &&
    settings.appId,
  );
  const credentialsValid = settings?.validationStatus === "CONNECTED";
  const webhookVerified = Boolean(settings?.webhookVerifiedAt);
  const editable = Boolean(settings?.storageAvailable && !stale && !busy);
  const secretValid = (value: string, exists: boolean) =>
    value.trim() ? /^\S{16,4096}$/.test(value.trim()) : exists;
  const canSave = Boolean(
    editable &&
    !replacement &&
    changed &&
    [phoneNumberId, wabaId, appId].every((id) =>
      /^[0-9]{1,32}$/.test(id.trim()),
    ) &&
    secretValid(accessToken, Boolean(settings?.tokenLast4)) &&
    secretValid(appSecret, Boolean(settings?.hasAppSecret)),
  );
  const canReplace = Boolean(
    editable &&
    settings?.connectionId &&
    (phoneNumberId.trim() !== settings.phoneNumberId ||
      wabaId.trim() !== settings.wabaId ||
      appId.trim() !== settings.appId) &&
    [phoneNumberId, wabaId, appId].every((id) =>
      /^[0-9]{1,32}$/.test(id.trim()),
    ) &&
    secretValid(accessToken, false) &&
    secretValid(
      appSecret,
      Boolean(settings.hasAppSecret && appId.trim() === settings.appId),
    ),
  );
  const savedReady = editable && saved && !changed && !replacement;
  const selectedTemplate = templates?.find(
    (template) => template.id === templateId,
  );
  const testTemplates = templates?.filter(
    (template) =>
      !template.parameters.length &&
      !template.header &&
      !template.footer &&
      !template.buttons?.length,
  );
  const selectedTestTemplate = testTemplates?.find(
    (template) => template.id === testTemplateId,
  );
  const canSendTest = Boolean(
    savedReady &&
    credentialsValid &&
    selectedTestTemplate &&
    /^[1-9][0-9]{6,14}$/.test(recipient.trim()),
  );
  const canImportTemplate = Boolean(
    savedReady &&
    credentialsValid &&
    selectedTemplate &&
    ["MARKETING", "UTILITY"].includes(selectedTemplate.category.toUpperCase()),
  );
  const newCampaigns = campaignIds.filter(
    (id) => !settings?.campaignIds.includes(id),
  );
  const canActivate = Boolean(
    savedReady &&
    settings?.runtimeAvailable &&
    credentialsValid &&
    webhookVerified &&
    campaignIds.length &&
    (!settings?.enabled || newCampaigns.length),
  );
  const setupLabel = !settings
    ? error
      ? "Status unavailable"
      : "Checking configuration"
    : settings.enabled
      ? "Live sending enabled"
      : webhookVerified && credentialsValid
        ? "Ready to activate"
        : credentialsValid
          ? "Credentials valid"
          : saved
            ? "Credentials saved"
            : "Not configured";
  const edit = (change: () => void) => {
    change();
    setError("");
    setNotice("");
  };
  const run = async (action: string, operation: () => Promise<void>) => {
    if (busy || stale || !mounted.current) return;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (caught) {
      if (!mounted.current) return;
      setError(
        caught instanceof Error
          ? caught.message
          : "This action could not be completed.",
      );
      if (caught instanceof WhatsappCloudRequestError && caught.status === 409)
        setStale(true);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const refreshCapabilities = () => {
    void workspace?.refreshCapabilities?.().catch(() => undefined);
  };
  const save = () => {
    if (!settings || !canSave) return;
    const draft = {
      revision: settings.revision,
      phoneNumberId: phoneNumberId.trim(),
      wabaId: wabaId.trim(),
      appId: appId.trim(),
      ...(accessToken.trim() ? { accessToken: accessToken.trim() } : {}),
      ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
    };
    setAccessToken("");
    setAppSecret("");
    setVerifyToken("");
    void run("saving", async () => {
      const value = await saveWhatsappCloudSettings(draft);
      if (!mounted.current) return;
      acceptSettings(value);
      setTemplates(null);
      setTemplateId("");
      setTestTemplateId("");
      setNotice(
        "Credentials saved. Validate them, then verify the webhook before enabling live sending. Whap remains available.",
      );
      refreshCapabilities();
    });
  };
  const cancelReplacement = () => {
    if (!settings || busy) return;
    acceptSettings(settings);
    setAccessToken("");
    setAppSecret("");
    setReplacement(null);
    setError("");
    setNotice("");
    if (stale) setReload((value) => value + 1);
  };
  const replace = () => {
    if (!settings?.connectionId || !canReplace || replacement !== "review")
      return;
    const draft = {
      revision: settings.revision,
      connectionId: settings.connectionId,
      phoneNumberId: phoneNumberId.trim(),
      wabaId: wabaId.trim(),
      appId: appId.trim(),
      accessToken: accessToken.trim(),
      ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
    };
    setAccessToken("");
    setAppSecret("");
    setVerifyToken("");
    void run("replacing", async () => {
      const value = await replaceWhatsappCloudSettings(draft);
      if (!mounted.current) return;
      acceptSettings(value);
      setReplacement(null);
      setTemplates(null);
      setTemplateId("");
      setTestTemplateId("");
      setRecipient("");
      setNotice(
        "Connection replaced. Previous campaigns remain disabled and their history is preserved. Validate the new credentials, then set up the new callback URL and verify token in Meta before activating new campaigns.",
      );
      refreshCapabilities();
    });
  };
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      if (mounted.current) setNotice(`${label} copied.`);
    } catch {
      if (mounted.current)
        setError(
          `Copy is unavailable. Select and copy the ${label.toLowerCase()} field.`,
        );
    }
  };

  return (
    <section
      className="ln-panel ln-cloud-card"
      aria-labelledby="connections-cloud-heading"
    >
      <div className="ln-connections-heading">
        <div className="ln-connections-title">
          <span className="ln-connections-icon">
            <Icon name="phone" size={22} />
          </span>
          <div>
            <h2 id="connections-cloud-heading">WhatsApp Cloud API</h2>
            <p>Connect a Meta business phone number for selected campaigns</p>
          </div>
        </div>
        <span role="status">
          <Badge tone={settings?.enabled ? "green" : "neutral"}>
            {setupLabel}
          </Badge>
        </span>
      </div>
      <p className="ln-cloud-intro">
        Save and check your Meta credentials here. Existing Whap campaigns keep
        their sender during setup. Live sending starts only when you activate
        selected campaigns.
      </p>
      {busy === "loading" && (
        <p className="ln-cloud-help" role="status">
          Loading WhatsApp Cloud settings…
        </p>
      )}
      {error && (
        <div className="ln-cloud-alert" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="ln-button-secondary"
            disabled={Boolean(busy)}
            onClick={() => setReload((value) => value + 1)}
          >
            Reload Cloud settings
          </button>
        </div>
      )}
      {notice && (
        <p className="ln-cloud-notice" role="status">
          {notice}
        </p>
      )}
      {settings && busy !== "loading" && (
        <>
          <ol
            className="ln-cloud-progress"
            aria-label="WhatsApp Cloud setup status"
          >
            {[
              { label: "Credentials saved", done: saved },
              { label: "Credentials valid", done: credentialsValid },
              { label: "Webhook verified", done: webhookVerified },
              { label: "Live sending enabled", done: settings.enabled },
            ].map((step, index) => (
              <li
                key={step.label}
                className={step.done ? "is-complete" : undefined}
              >
                <span aria-hidden="true">
                  {step.done ? <Icon name="check" size={12} /> : index + 1}
                </span>
                {step.label}
                <span className="ln-sr-only">
                  {step.done ? ": complete" : ": pending"}
                </span>
              </li>
            ))}
          </ol>
          {!settings.storageAvailable && (
            <p className="ln-cloud-alert" role="alert">
              Secure credential storage is not configured on this server. Ask
              your administrator to finish setup.
            </p>
          )}
          {!settings.runtimeAvailable && (
            <p className="ln-cloud-help">
              Live campaign sending is disabled on this server. You can save
              credentials and prepare the connection before your administrator
              enables it.
            </p>
          )}
          {settings.validationStatus === "FAILED" && (
            <p className="ln-cloud-alert" role="alert">
              {cloudFailure(settings.lastErrorCode)}
            </p>
          )}
          <form
            className="ln-cloud-section"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              if (replacement === "editing" && canReplace)
                setReplacement("review");
              else if (!replacement) save();
            }}
          >
            <h3>1. Add Meta credentials</h3>
            <p className="ln-cloud-help">
              Use the IDs and credentials for the same Meta app and WhatsApp
              Business Account.
            </p>
            {settings.connectionId && !replacement && (
              <div className="ln-cloud-replacement-option">
                <p className="ln-cloud-help">
                  To use a different phone number, WhatsApp account, or Meta
                  app, replace this connection. Previous campaigns keep their
                  history and cannot use the new connection.
                </p>
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={!editable}
                  onClick={() => {
                    setReplacement("editing");
                    setPhoneNumberId("");
                    setWabaId("");
                    setAppId(settings.appId);
                    setAccessToken("");
                    setAppSecret("");
                    setVerifyToken("");
                    setError("");
                    setNotice("");
                  }}
                >
                  Replace connection
                </button>
              </div>
            )}
            {replacement && (
              <p className="ln-cloud-alert">
                Enter the new phone number and account IDs, plus an access token
                with permission to use them. Replacing the connection disables
                sending for its {settings.campaignIds.length} assigned campaign
                {settings.campaignIds.length === 1 ? "" : "s"}. Their history
                and original sender assignments are preserved.
              </p>
            )}
            <fieldset disabled={!editable || replacement === "review"}>
              <div className="ln-cloud-fields">
                <label className="ln-field" htmlFor="cloud-phone-id">
                  Phone Number ID
                  <input
                    id="cloud-phone-id"
                    inputMode="numeric"
                    value={phoneNumberId}
                    maxLength={32}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) =>
                      edit(() => setPhoneNumberId(event.target.value))
                    }
                    placeholder="Enter Phone Number ID"
                  />
                </label>
                <label className="ln-field" htmlFor="cloud-waba-id">
                  WhatsApp Business Account ID
                  <input
                    id="cloud-waba-id"
                    inputMode="numeric"
                    value={wabaId}
                    maxLength={32}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) =>
                      edit(() => setWabaId(event.target.value))
                    }
                    placeholder="Enter WABA ID"
                  />
                </label>
                <label className="ln-field" htmlFor="cloud-app-id">
                  Meta App ID
                  <input
                    id="cloud-app-id"
                    inputMode="numeric"
                    value={appId}
                    maxLength={32}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) =>
                      edit(() => setAppId(event.target.value))
                    }
                    placeholder="Enter App ID"
                  />
                </label>
                <label className="ln-field" htmlFor="cloud-access-token">
                  {replacement
                    ? "New access token"
                    : settings.tokenLast4
                      ? "Replace access token"
                      : "Access token"}
                  <input
                    id="cloud-access-token"
                    type="password"
                    value={accessToken}
                    maxLength={4096}
                    autoComplete="new-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    onChange={(event) =>
                      edit(() => setAccessToken(event.target.value))
                    }
                    placeholder={
                      settings.tokenLast4 && !replacement
                        ? "Leave blank to keep the saved token"
                        : "Paste access token"
                    }
                    aria-describedby="cloud-token-help"
                  />
                  <small id="cloud-token-help">
                    {replacement
                      ? "Required for the new connection. Stored securely and never shown again."
                      : settings.tokenLast4
                        ? `Saved token ending in ${settings.tokenLast4}.`
                        : "Stored securely. The saved token is never shown again."}
                  </small>
                </label>
                <label className="ln-field" htmlFor="cloud-app-secret">
                  {settings.hasAppSecret ? "Replace app secret" : "App secret"}
                  <input
                    id="cloud-app-secret"
                    type="password"
                    value={appSecret}
                    maxLength={4096}
                    autoComplete="new-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    onChange={(event) =>
                      edit(() => setAppSecret(event.target.value))
                    }
                    placeholder={
                      settings.hasAppSecret &&
                      (!replacement || appId.trim() === settings.appId)
                        ? "Leave blank to keep the saved secret"
                        : "Paste app secret"
                    }
                    aria-describedby="cloud-secret-help"
                  />
                  <small id="cloud-secret-help">
                    {replacement && appId.trim() !== settings.appId
                      ? "A new app secret is required when changing Meta apps."
                      : settings.hasAppSecret
                        ? "An app secret is saved securely."
                        : "Used to verify that incoming webhooks came from Meta."}
                  </small>
                </label>
              </div>
              <div className="ln-cloud-actions">
                <button
                  type="submit"
                  className="ln-button-primary"
                  disabled={replacement ? !canReplace : !canSave}
                >
                  {replacement
                    ? "Review replacement"
                    : busy === "saving"
                      ? "Saving…"
                      : "Save credentials"}
                </button>
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={!savedReady}
                  onClick={() =>
                    void run("validating", async () => {
                      const result = await validateWhatsappCloudSettings(
                        settings.revision,
                      );
                      if (!mounted.current) return;
                      if (
                        !result.persisted ||
                        result.settings.revision !== settings.revision
                      ) {
                        setStale(true);
                        setError(
                          "Cloud settings changed during validation. Reload before continuing.",
                        );
                        return;
                      }
                      acceptSettings(result.settings);
                      refreshCapabilities();
                      if (result.success)
                        setNotice(
                          "Saved credentials are valid. This check did not send a message or enable live sending.",
                        );
                      else setError(cloudFailure(result.errorCode));
                    })
                  }
                >
                  <Icon name="refresh" size={14} />
                  {busy === "validating"
                    ? "Validating…"
                    : "Validate credentials"}
                </button>
              </div>
            </fieldset>
            {replacement === "review" && (
              <section
                className="ln-cloud-replacement-review"
                aria-labelledby="cloud-replacement-heading"
              >
                <h4 id="cloud-replacement-heading">
                  Review connection replacement
                </h4>
                <div className="ln-cloud-replacement-identities">
                  <div>
                    <h5>Current connection</h5>
                    <dl>
                      <dt>Phone Number ID</dt>
                      <dd>{settings.phoneNumberId}</dd>
                      <dt>WhatsApp Business Account ID</dt>
                      <dd>{settings.wabaId}</dd>
                      <dt>Meta App ID</dt>
                      <dd>{settings.appId}</dd>
                    </dl>
                  </div>
                  <div>
                    <h5>New connection</h5>
                    <dl>
                      <dt>Phone Number ID</dt>
                      <dd>{phoneNumberId.trim()}</dd>
                      <dt>WhatsApp Business Account ID</dt>
                      <dd>{wabaId.trim()}</dd>
                      <dt>Meta App ID</dt>
                      <dd>{appId.trim()}</dd>
                    </dl>
                  </div>
                </div>
                <p className="ln-cloud-help">
                  Previous campaigns remain disabled and cannot be reassigned to
                  this new connection. Their history is preserved. The new
                  connection starts disabled and requires credential validation,
                  a new callback URL and verify token in Meta, and a verified
                  webhook before you can activate new campaigns. This action
                  does not send a message.
                </p>
                <div className="ln-cloud-actions">
                  <button
                    type="button"
                    className="ln-button-primary"
                    disabled={!canReplace}
                    onClick={replace}
                  >
                    {busy === "replacing"
                      ? "Replacing…"
                      : "Confirm replacement"}
                  </button>
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={!editable}
                    onClick={() => setReplacement("editing")}
                  >
                    Edit replacement
                  </button>
                </div>
              </section>
            )}
            {replacement && (
              <div className="ln-cloud-actions">
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={Boolean(busy)}
                  onClick={cancelReplacement}
                >
                  Cancel replacement
                </button>
              </div>
            )}
            <p className="ln-cloud-help">
              {replacement
                ? "Review and confirm the replacement before validating the new connection."
                : changed
                  ? "Save your changes before validating, testing, or activating Cloud API."
                  : "Validation checks the saved account and phone number with Meta. It does not send a message."}
            </p>
          </form>

          <div className="ln-cloud-section">
            <h3>2. Verify the webhook</h3>
            <p className="ln-cloud-help">
              Add this callback URL and verify token to your Meta app's WhatsApp
              webhook settings, then subscribe to messages. Refresh the status
              after Meta verifies the callback.
            </p>
            {saved ? (
              <>
                <div className="ln-cloud-copy">
                  <label className="ln-field" htmlFor="cloud-webhook-url">
                    Callback URL
                    <input
                      id="cloud-webhook-url"
                      readOnly
                      value={settings.webhookUrl ?? ""}
                      placeholder="Callback URL unavailable"
                      onFocus={(event) => event.target.select()}
                    />
                  </label>
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={!settings.webhookUrl}
                    onClick={() =>
                      void copy(settings.webhookUrl!, "Callback URL")
                    }
                  >
                    Copy URL
                  </button>
                </div>
                <div className="ln-cloud-copy">
                  <label className="ln-field" htmlFor="cloud-verify-token">
                    Verify token
                    <input
                      id="cloud-verify-token"
                      readOnly
                      type="password"
                      value={verifyToken}
                      placeholder="Load the generated token to copy it"
                      autoComplete="off"
                      onFocus={(event) => event.target.select()}
                    />
                  </label>
                  {verifyToken ? (
                    <button
                      type="button"
                      className="ln-button-secondary"
                      onClick={() => void copy(verifyToken, "Verify token")}
                    >
                      Copy token
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ln-button-secondary"
                      disabled={!savedReady}
                      onClick={() =>
                        void run("token", async () => {
                          const value = await revealWhatsappVerifyToken();
                          if (!mounted.current) return;
                          if (value.revision !== settings.revision) {
                            setStale(true);
                            setError(
                              "Cloud settings changed. Reload before copying the verify token.",
                            );
                            return;
                          }
                          setVerifyToken(value.verifyToken);
                        })
                      }
                    >
                      {busy === "token" ? "Loading…" : "Load verify token"}
                    </button>
                  )}
                </div>
                <div className="ln-cloud-actions">
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={Boolean(busy) || changed}
                    onClick={() => setReload((value) => value + 1)}
                  >
                    <Icon name="refresh" size={14} />
                    Refresh webhook status
                  </button>
                  {verifyToken && (
                    <button
                      type="button"
                      className="ln-button-ghost"
                      onClick={() => setVerifyToken("")}
                    >
                      Hide token
                    </button>
                  )}
                  <p className="ln-cloud-help">
                    {webhookVerified
                      ? "Meta verified this callback."
                      : "Waiting for Meta to verify this callback."}
                  </p>
                </div>
              </>
            ) : (
              <p className="ln-cloud-empty">
                Save credentials to generate the webhook callback and verify
                token.
              </p>
            )}
          </div>

          <div className="ln-cloud-section">
            <h3>3. Import approved templates</h3>
            <p className="ln-cloud-help">
              Import multiple approved Meta templates, one at a time. Each stays
              in Templates for campaign launches and funnel follow-ups.
            </p>
            <fieldset disabled={!savedReady || !credentialsValid}>
              <button
                type="button"
                className="ln-button-secondary"
                onClick={() =>
                  void run("templates", async () => {
                    const value = await readWhatsappCloudTemplates();
                    if (!mounted.current) return;
                    setTemplates(value);
                    setTemplateId("");
                    setTestTemplateId("");
                    setNotice(
                      value.length
                        ? "Approved templates loaded. Choose a template to import, then repeat to add more."
                        : "No approved templates were returned for this account.",
                    );
                  })
                }
              >
                {busy === "templates"
                  ? "Loading templates…"
                  : templates
                    ? "Reload approved templates"
                    : "Load approved templates"}
              </button>
              {templates !== null && (
                <>
                  <div className="ln-cloud-fields ln-cloud-template-fields ln-cloud-import-fields">
                    <label className="ln-field" htmlFor="cloud-import-template">
                      Template to import
                      <select
                        id="cloud-import-template"
                        value={templateId}
                        onChange={(event) =>
                          edit(() => setTemplateId(event.target.value))
                        }
                      >
                        <option value="">Choose an approved template</option>
                        {templates.map((template) => (
                          <option key={template.id} value={template.id}>
                            {template.name} ·{" "}
                            {templateLanguageLabel(template.language)}
                            {template.parameters.length
                              ? " · has variables"
                              : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {selectedTemplate && (
                    <p className="ln-cloud-empty">{selectedTemplate.body}</p>
                  )}
                  <div className="ln-cloud-actions">
                    <button
                      type="button"
                      className="ln-button-secondary"
                      disabled={!canImportTemplate}
                      onClick={() =>
                        void run("importing", async () => {
                          if (!selectedTemplate) return;
                          const imported = await importWhatsappCloudTemplate(
                            settings.revision,
                            selectedTemplate.id,
                          );
                          if (!mounted.current) return;
                          acceptSettings(imported.settings);
                          await workspace?.refreshMetadata();
                          if (mounted.current)
                            setNotice(
                              "Template imported and available in Templates. Choose another to import; your existing templates stay available.",
                            );
                        })
                      }
                    >
                      <Icon name="plus" size={14} />
                      {busy === "importing"
                        ? "Importing template…"
                        : "Import selected template"}
                    </button>
                  </div>
                  {selectedTemplate && !canImportTemplate && savedReady && (
                    <p className="ln-cloud-help">
                      Campaign templates must be Marketing or Utility. After
                      importing, map any variables in Templates.
                    </p>
                  )}
                </>
              )}
            </fieldset>
            {!credentialsValid && (
              <p className="ln-cloud-help">
                Validate the saved credentials to load approved templates.
              </p>
            )}

            <section
              className="ln-cloud-test"
              aria-labelledby="cloud-test-heading"
            >
              <h4 id="cloud-test-heading">Send a test message (optional)</h4>
              <p className="ln-cloud-help">
                Choose a body-only template without variables and a recipient.
                Each click sends one real WhatsApp message. You can repeat the
                test when needed; importing a template does not send a message.
              </p>
              <fieldset disabled={!savedReady || !credentialsValid}>
                {Boolean(testTemplates?.length) && (
                  <>
                    <div className="ln-cloud-fields">
                      <label className="ln-field" htmlFor="cloud-test-template">
                        Template to test
                        <select
                          id="cloud-test-template"
                          value={testTemplateId}
                          onChange={(event) =>
                            edit(() => setTestTemplateId(event.target.value))
                          }
                        >
                          <option value="">
                            Choose a template without variables
                          </option>
                          {testTemplates?.map((template) => (
                            <option key={template.id} value={template.id}>
                              {template.name} ·{" "}
                              {templateLanguageLabel(template.language)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label
                        className="ln-field"
                        htmlFor="cloud-test-recipient"
                      >
                        Test recipient
                        <input
                          id="cloud-test-recipient"
                          type="tel"
                          value={recipient}
                          maxLength={15}
                          placeholder="919876543210"
                          autoComplete="off"
                          onChange={(event) =>
                            edit(() => setRecipient(event.target.value))
                          }
                          aria-describedby="cloud-recipient-help"
                        />
                        <small id="cloud-recipient-help">
                          Include the country code, using digits only.
                        </small>
                      </label>
                    </div>
                    {selectedTestTemplate && (
                      <p className="ln-cloud-empty">
                        {selectedTestTemplate.body}
                      </p>
                    )}
                  </>
                )}
                {!testTemplates?.length && (
                  <p className="ln-cloud-help">
                    {!credentialsValid
                      ? "Validate the saved credentials, then load approved templates above to prepare a test."
                      : templates === null
                        ? "Load approved templates above to choose a template for testing."
                        : "No approved templates without variables are available for testing."}
                  </p>
                )}
                <div className="ln-cloud-actions">
                  <button
                    type="button"
                    className="ln-button-secondary"
                    disabled={!canSendTest}
                    onClick={() =>
                      void run("testing", async () => {
                        if (!selectedTestTemplate) return;
                        const result = await sendWhatsappCloudTest({
                          revision: settings.revision,
                          recipient: recipient.trim(),
                          templateName: selectedTestTemplate.name,
                          language: selectedTestTemplate.language,
                        });
                        if (!mounted.current) return;
                        if (
                          !result.persisted ||
                          result.settings.revision !== settings.revision
                        ) {
                          setStale(true);
                          setError(
                            result.success
                              ? "Meta accepted the test message, but Cloud settings changed during the request. Reload before continuing."
                              : "Cloud settings changed during the test. Reload before continuing.",
                          );
                          return;
                        }
                        acceptSettings(result.settings);
                        if (result.success)
                          setNotice(
                            "Meta accepted the test message. Delivery is not yet confirmed. Live campaign sending is unchanged.",
                          );
                        else setError(cloudFailure(result.errorCode));
                      })
                    }
                  >
                    <Icon name="send" size={14} />
                    {busy === "testing" ? "Sending test…" : "Send test message"}
                  </button>
                </div>
              </fieldset>
            </section>
          </div>

          <div className="ln-cloud-section">
            <h3>4. Enable selected campaigns</h3>
            <p className="ln-cloud-help">
              Choose new draft campaigns to send through WhatsApp Cloud API.
              Existing Whap campaigns keep their current sender. Activation does
              not launch a campaign or send a message.
            </p>
            {settings.campaignIds.length > 0 && (
              <p className="ln-cloud-help">
                {settings.campaignIds.length} campaign
                {settings.campaignIds.length === 1 ? " is" : "s are"} already
                assigned to Cloud API. These assignments are preserved.
              </p>
            )}
            <fieldset
              disabled={!savedReady}
              aria-label="Campaigns for WhatsApp Cloud API"
            >
              {settings.eligibleCampaigns.length ? (
                <div className="ln-cloud-campaigns">
                  {settings.eligibleCampaigns.map((campaign) => (
                    <label
                      className="ln-cloud-campaign-choice"
                      key={campaign.id}
                    >
                      <input
                        type="checkbox"
                        checked={campaignIds.includes(campaign.id)}
                        disabled={settings.campaignIds.includes(campaign.id)}
                        onChange={(event) =>
                          edit(() =>
                            setCampaignIds((current) =>
                              event.target.checked
                                ? [...current, campaign.id]
                                : current.filter((id) => id !== campaign.id),
                            ),
                          )
                        }
                      />
                      <span>{campaign.name}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <p className="ln-cloud-empty">
                  No new draft campaigns are available. Create a draft campaign,
                  then reload these settings to select it.
                </p>
              )}
            </fieldset>
            <div className="ln-cloud-actions">
              <button
                type="button"
                className="ln-button-primary"
                disabled={!canActivate}
                onClick={() =>
                  void run("activating", async () => {
                    const value = await activateWhatsappCloud(
                      settings.revision,
                      campaignIds,
                    );
                    if (!mounted.current) return;
                    acceptSettings(value);
                    setNotice(
                      "WhatsApp Cloud API is enabled for the selected campaigns. Launch a campaign from Campaigns when ready.",
                    );
                    refreshCapabilities();
                  })
                }
              >
                {busy === "activating"
                  ? "Activating…"
                  : settings.enabled
                    ? "Enable selected campaigns"
                    : "Activate live sending"}
              </button>
              {settings.enabled && (
                <button
                  type="button"
                  className="ln-button-secondary"
                  disabled={Boolean(busy) || stale || Boolean(replacement)}
                  onClick={() =>
                    void run("deactivating", async () => {
                      const value = await deactivateWhatsappCloud(
                        settings.revision,
                      );
                      if (!mounted.current) return;
                      acceptSettings(value);
                      setNotice(
                        "Cloud API live sending is disabled. Campaign assignments are preserved; Whap remains available.",
                      );
                      refreshCapabilities();
                    })
                  }
                >
                  {busy === "deactivating"
                    ? "Deactivating…"
                    : "Deactivate Cloud API"}
                </button>
              )}
            </div>
            {(!credentialsValid || !webhookVerified || !campaignIds.length) && (
              <p className="ln-cloud-help">
                Activation requires valid saved credentials, a verified webhook,
                and at least one selected campaign.
              </p>
            )}
          </div>
          <div className="ln-cloud-note">
            <Icon name="shield" size={16} />
            <p>
              Only workspace Owners can manage this connection. Access tokens
              and app secrets are never stored in browser storage. Configuration
              and validation do not confirm message delivery.
            </p>
          </div>
        </>
      )}
    </section>
  );
}
