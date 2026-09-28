import { useEffect, useId, useRef, useState } from "react";
import { loanPageHref } from "./navigation";
import { Icon } from "./ui";
import "./AccountMenu.css";

export interface AccountAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
}

export function ProfileIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="12" cy="7.5" r="4" />
      <path d="M5.5 13h13a3 3 0 0 1 3 3v.5c0 3.2-4.2 5-9.5 5s-9.5-1.8-9.5-5V16a3 3 0 0 1 3-3Z" />
    </svg>
  );
}

export function AccountMenu({
  name,
  email,
  subtitle,
  profile = false,
  owner = false,
  actions = [],
  whapTestUrl,
}: {
  name: string;
  email?: string;
  subtitle: string;
  profile?: boolean;
  owner?: boolean;
  actions?: AccountAction[];
  whapTestUrl?: string;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const lastOnOpen = useRef(false);
  const id = useId();
  const items = () =>
    Array.from(
      container.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const choices = items();
    (lastOnOpen.current ? choices.at(-1) : choices[0])?.focus();
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !container.current?.contains(event.target)
      )
        setOpen(false);
    };
    const navigate = () => setOpen(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("hashchange", navigate);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("hashchange", navigate);
    };
  }, [open]);

  return (
    <div
      className="ln-account"
      ref={container}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
    >
      <button
        ref={trigger}
        className={`ln-account-trigger${open ? " is-open" : ""}`}
        type="button"
        aria-label="Account menu"
        title={`${name} · ${subtitle}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          lastOnOpen.current = false;
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.preventDefault();
            close();
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            lastOnOpen.current = event.key === "ArrowUp";
            setOpen(true);
          }
        }}
      >
        <ProfileIcon />
      </button>
      {open && (
        <div className="ln-account-popover">
          <div className="ln-account-identity">
            <span className="ln-account-avatar">
              <ProfileIcon />
            </span>
            <div>
              <strong>{name}</strong>
              {email && email !== name && <span>{email}</span>}
              <small>{subtitle}</small>
            </div>
          </div>
          <div
            id={id}
            role="menu"
            aria-label="Account"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                close();
                return;
              }
              if (event.key === "Tab") {
                close();
                return;
              }
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
                return;
              event.preventDefault();
              const choices = items();
              if (!choices.length) return;
              const index = choices.indexOf(
                document.activeElement as HTMLElement,
              );
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? choices.length - 1
                    : (index +
                        (event.key === "ArrowDown" ? 1 : -1) +
                        choices.length) %
                      choices.length;
              choices[next]?.focus();
            }}
          >
            {profile && (
              <div className="ln-account-group">
                <a
                  role="menuitem"
                  tabIndex={-1}
                  href={loanPageHref("Profile")}
                  onClick={close}
                >
                  <Icon name="user" />
                  Profile
                </a>
              </div>
            )}
            {owner && (
              <div
                className="ln-account-group"
                role="group"
                aria-label="Workspace settings"
              >
                <span className="ln-account-label" aria-hidden="true">
                  Settings
                </span>
                <a
                  role="menuitem"
                  tabIndex={-1}
                  href={loanPageHref("Settings")}
                  onClick={close}
                >
                  <Icon name="users" />
                  Team
                </a>
                <a
                  role="menuitem"
                  tabIndex={-1}
                  href={loanPageHref("Settings", { tab: "ai-provider" })}
                  onClick={close}
                >
                  <Icon name="sparkles" />
                  AI Provider
                </a>
                <a
                  role="menuitem"
                  tabIndex={-1}
                  href={loanPageHref("Settings", { tab: "connections" })}
                  onClick={close}
                >
                  <Icon name="messages" />
                  Connections
                </a>
              </div>
            )}
            {whapTestUrl && (
              <div className="ln-account-group">
                <a
                  role="menuitem"
                  tabIndex={-1}
                  href={whapTestUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open the local Whap simulator in a new tab"
                  onClick={close}
                >
                  <Icon name="messages" />
                  <span>Test with Whap</span>
                  <span className="ln-account-external" aria-hidden="true">
                    <Icon name="arrow-up-right" size={14} />
                  </span>
                </a>
              </div>
            )}
            {actions.length > 0 && (
              <div className="ln-account-group">
                {actions.map((action) => (
                  <button
                    key={action.label}
                    role="menuitem"
                    tabIndex={-1}
                    type="button"
                    disabled={action.disabled}
                    onClick={() => {
                      close();
                      action.onSelect();
                    }}
                  >
                    <Icon
                      name={action.label === "Sign in" ? "log-in" : "log-out"}
                    />
                    {action.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
