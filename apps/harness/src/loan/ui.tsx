import type { ReactNode } from "react";
import { initials } from "./types";

const paths: Record<string, string> = {
  "log-out": "M9 4H4v16h5M10 12h11m-4-4 4 4-4 4",
  "log-in": "M15 4h5v16h-5M3 12h12m-4-4 4 4-4 4",
  activity: "M3 12h4l3-9 4 18 3-9h4",
  "check-check": "m2 12 4 4L16 6m-4 10 3 3 7-9",
  user: "M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2",
  car: "M3 12h18v7H3ZM5 12l2-7h10l2 7M6 19v2M18 19v2M6 15h2M16 15h2",
  graduation: "m2 9 10-6 10 6-10 6ZM6 12v6l6 3 6-3v-6M22 9v8",
  building:
    "M4 21V3h11v18M15 9h5v12M2 21h20M7 7h1M11 7h1M7 11h1M11 11h1M8 21v-5h3v5",
  edit: "m15 4 5 5M3 21l5-1L21 7l-5-5L3 15ZM3 21h18",
  dashboard: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  calendar: "M4 5h16v16H4zM8 3v4M16 3v4M4 11h16M8 15h2M14 15h2",
  messages: "M21 11a8 8 0 0 1-8 8H7l-5 3 2-6a8 8 0 1 1 17-5ZM8 10h8M8 14h5",
  users:
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 4a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-4M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
  megaphone: "M3 10v5h4l13 5V4L7 10H3ZM7 15l2 6h4l-2-5M7 10v5",
  filter: "M3 4h18l-7 8v7l-4 2v-9Z",
  bot: "M5 7h14a2 2 0 0 1 2 2v10H3V9a2 2 0 0 1 2-2ZM12 3v4M8 11v3M16 11v3M8 17h8M1 11v5M23 11v5",
  file: "M14 2H4v20h16V8ZM14 2v6h6M8 12h8M8 16h6",
  folder: "M3 5h6l2 3h10v12H3Z",
  sparkles:
    "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5ZM20 2v4M18 4h4",
  settings:
    "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1Z",
  search: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM15 15l6 6",
  plus: "M12 5v14M5 12h14",
  x: "M6 6l12 12M18 6 6 18",
  check: "m5 12 4 4L19 6",
  "chevron-down": "m6 9 6 6 6-6",
  "chevron-right": "m9 6 6 6-6 6",
  "chevron-left": "m15 6-6 6 6 6",
  "arrow-right": "M4 12h16m-6-6 6 6-6 6",
  "arrow-left": "M20 12H4m6-6-6 6 6 6",
  "arrow-up-right": "M6 18 18 6M6 6h12v12",
  download: "M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4",
  upload: "M12 16V4m-5 5 5-5 5 5M4 17v4h16v-4",
  menu: "M4 6h16M4 12h16M4 18h16",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2",
  phone: "m8 3 2 5-3 2a14 14 0 0 0 7 7l2-3 5 2v4c-9 3-20-8-17-17Z",
  send: "m3 3 19 9-19 9 4-9ZM7 12h15",
  note: "M4 3h16v13l-5 5H4ZM15 21v-5h5M8 8h8M8 12h5",
  pause: "M7 4h3v16H7zM14 4h3v16h-3z",
  play: "m7 4 14 8-14 8Z",
  briefcase: "M3 7h18v14H3zM8 7V3h8v4M3 12l9 3 9-3M10 14h4",
  home: "m3 10 9-8 9 8v11h-7v-7h-4v7H3Z",
  help: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM9 9a3 3 0 1 1 5 2c-2 1-2 2-2 3M12 17h.01",
  refresh: "M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 14 6M4 12a8 8 0 0 0 14 6",
  shield: "m12 2 9 4v6c0 6-9 10-9 10S3 18 3 12V6Zm-4 10 3 3 5-6",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 11v6M12 7h.01",
  link: "m9 15 6-6M8 17l-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0M16 7l1-1a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0",
  paperclip: "m9 13 7-7a3 3 0 0 1 4 4L10 20a5 5 0 0 1-7-7L13 3",
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        d={
          paths[
            name === "file-text"
              ? "file"
              : name === "message-circle"
                ? "messages"
                : name
          ] ?? paths.file
        }
      />
    </svg>
  );
}
export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "orange" | "green" | "blue" | "red" | "neutral";
}) {
  return <span className={`ln-badge ln-badge-${tone}`}>{children}</span>;
}
export function Avatar({
  name,
  small = false,
}: {
  name: string;
  small?: boolean;
}) {
  return (
    <span
      className={`ln-avatar${small ? " ln-avatar-small" : ""}`}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}
export function PageHeader({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <header className="ln-page-header">
      <div>
        {eyebrow && <p className="ln-eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        {description && <p className="ln-page-description">{description}</p>}
      </div>
      {action && <div className="ln-header-action">{action}</div>}
    </header>
  );
}
export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="ln-empty">
      <span className="ln-empty-icon">
        <Icon name="search" size={24} />
      </span>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
