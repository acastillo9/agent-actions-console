import { useId } from "react";
import type { ReactElement, ReactNode } from "react";

export interface BrandMarkProps {
  size?: number;
  className?: string;
  title?: string;
}

export function BrandMark({ size = 32, className, title }: BrandMarkProps = {}): ReactElement {
  const id = useId();
  const bgId = `${id}-bg`;
  const accentId = `${id}-accent`;
  const titleId = `${id}-title`;
  const hasTitle = typeof title === "string" && title.trim().length > 0;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 96 96"
      className={className}
      focusable="false"
      role={hasTitle ? "img" : undefined}
      aria-labelledby={hasTitle ? titleId : undefined}
      aria-hidden={hasTitle ? undefined : "true"}
    >
      {hasTitle ? <title id={titleId}>{title}</title> : null}
      <defs>
        <linearGradient id={bgId} x1="10" y1="8" x2="86" y2="88" gradientUnits="userSpaceOnUse">
          <stop stopColor="#0d3f3d" />
          <stop offset="1" stopColor="#102844" />
        </linearGradient>
        <linearGradient id={accentId} x1="20" y1="24" x2="76" y2="74" gradientUnits="userSpaceOnUse">
          <stop stopColor="#8af1df" />
          <stop offset="1" stopColor="#70a8ff" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="88" height="88" rx="24" fill={`url(#${bgId})`} />
      <rect
        x="4.75"
        y="4.75"
        width="86.5"
        height="86.5"
        rx="23.25"
        fill="none"
        stroke="#b2fff4"
        strokeOpacity="0.18"
        strokeWidth="1.5"
      />
      <path
        d="M23 31.5 37.5 43 23 54.5"
        fill="none"
        stroke={`url(#${accentId})`}
        strokeWidth="7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="44" y="51" width="29" height="7" rx="3.5" fill={`url(#${accentId})`} />
      <circle cx="65" cy="30" r="5" fill="#8af1df" />
      <circle cx="50" cy="30" r="3" fill="#70a8ff" fillOpacity="0.72" />
      <path
        d="M55 30h5"
        stroke="#70a8ff"
        strokeOpacity="0.72"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface IconProps {
  size?: number;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
}

interface IconBaseProps extends IconProps {
  children: ReactNode;
}

function IconBase({
  size = 16,
  className,
  "aria-hidden": ariaHidden = "true",
  children,
}: IconBaseProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={ariaHidden}
      focusable="false"
      className={className}
    >
      {children}
    </svg>
  );
}

export function GitBranch(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <line x1="6" x2="6" y1="3" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </IconBase>
  );
}

export function GitCommit(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="3" />
      <line x1="3" x2="9" y1="12" y2="12" />
      <line x1="15" x2="21" y1="12" y2="12" />
    </IconBase>
  );
}

export function GitPullRequest(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="18" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <path d="M13 6h3a2 2 0 0 1 2 2v7" />
      <line x1="6" x2="6" y1="9" y2="21" />
    </IconBase>
  );
}

export function Terminal(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" x2="20" y1="19" y2="19" />
    </IconBase>
  );
}

export function Play(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <polygon points="6 3 20 12 6 21 6 3" />
    </IconBase>
  );
}

export function Square(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
    </IconBase>
  );
}

export function Pause(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <rect x="6" y="4" width="4" height="16" rx="1" />
      <rect x="14" y="4" width="4" height="16" rx="1" />
    </IconBase>
  );
}

export function ShieldCheck(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </IconBase>
  );
}

export function CheckCircle(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </IconBase>
  );
}

export function AlertTriangle(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </IconBase>
  );
}

export function XCircle(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </IconBase>
  );
}

export function Clock(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </IconBase>
  );
}

export function Copy(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </IconBase>
  );
}

export function Check(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M20 6 9 17l-5-5" />
    </IconBase>
  );
}

export function Sun(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2" />
      <path d="M12 20v2" />
      <path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" />
      <path d="M2 12h2" />
      <path d="M20 12h2" />
      <path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </IconBase>
  );
}

export function Moon(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </IconBase>
  );
}

export function Monitor(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </IconBase>
  );
}

export function ChevronDown(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="m6 9 6 6 6-6" />
    </IconBase>
  );
}

export function ChevronRight(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="m9 18 6-6-6-6" />
    </IconBase>
  );
}

export function Search(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </IconBase>
  );
}

export function ExternalLink(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </IconBase>
  );
}

export function RefreshCw(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </IconBase>
  );
}

export function Plus(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </IconBase>
  );
}

export function ArrowLeft(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </IconBase>
  );
}

export function Cpu(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <rect width="16" height="16" x="4" y="4" rx="2" />
      <rect width="6" height="6" x="9" y="9" rx="1" />
      <path d="M15 2v2" />
      <path d="M15 20v2" />
      <path d="M2 15h2" />
      <path d="M2 9h2" />
      <path d="M20 15h2" />
      <path d="M20 9h2" />
      <path d="M9 2v2" />
      <path d="M9 20v2" />
    </IconBase>
  );
}

export function Ticket(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
      <path d="M13 5v2" />
      <path d="M13 17v2" />
      <path d="M13 11v2" />
    </IconBase>
  );
}

export function Lock(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </IconBase>
  );
}

export function Eye(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </IconBase>
  );
}

export function EyeOff(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </IconBase>
  );
}

export function Github(props: IconProps = {}): ReactElement {
  return (
    <IconBase {...props}>
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </IconBase>
  );
}
