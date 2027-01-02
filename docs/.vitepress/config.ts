import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

const repository = "https://github.com/acastillo9/agent-actions-console";

export default withMermaid(
  defineConfig({
    title: "Agent Actions Console",
    titleTemplate: ":title · Agent Actions Console",
    description:
      "Documentation for supervising long-running Pi coding agents locally or through trusted GitHub Actions workflows.",
    lang: "en-US",
    cleanUrls: true,
    lastUpdated: true,
    appearance: true,
    head: [
      ["link", { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" }],
      ["meta", { name: "theme-color", content: "#0b6b63" }],
      ["meta", { property: "og:type", content: "website" }],
      ["meta", { property: "og:site_name", content: "Agent Actions Console" }],
      [
        "meta",
        {
          property: "og:title",
          content: "Agent Actions Console Documentation",
        },
      ],
      [
        "meta",
        {
          property: "og:description",
          content:
            "Install, operate, and understand the browser console for supervised Pi coding-agent runs.",
        },
      ],
      [
        "meta",
        {
          property: "og:image",
          content: `${repository}/raw/main/docs/public/social-card.png`,
        },
      ],
      ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ],
    themeConfig: {
      logo: {
        src: "/logo.svg",
        alt: "Agent Actions Console",
      },
      nav: [
        { text: "Guide", link: "/guide/introduction", activeMatch: "^/guide/" },
        { text: "Console", link: "/console/", activeMatch: "^/console/(?!workflow-dashboard)" },
        {
          text: "Workflows",
          link: "/console/workflow-dashboard",
          activeMatch: "^/console/workflow-dashboard",
        },
        { text: "Deploy", link: "/deployment/", activeMatch: "^/(deployment/|operations)" },
        { text: "Reference", link: "/reference/", activeMatch: "^/reference/" },
        {
          text: "Project",
          items: [
            { text: "Architecture", link: "/architecture" },
            { text: "Threat model", link: "/threat-model" },
            { text: "Operations runbook", link: "/operations" },
            { text: "Development", link: "/development/" },
            { text: "Verification evidence", link: "/verification/" },
            { text: "GitHub repository", link: repository },
          ],
        },
      ],
      sidebar: {
        "/guide/": [
          {
            text: "Getting started",
            items: [
              { text: "Introduction", link: "/guide/introduction" },
              { text: "Installation", link: "/guide/installation" },
              { text: "Quick start", link: "/guide/quick-start" },
            ],
          },
          {
            text: "Choose a mode",
            items: [
              { text: "Local loopback bridge", link: "/guide/local-bridge" },
              { text: "Remote GitHub Actions runs", link: "/guide/remote-runs" },
            ],
          },
          {
            text: "Go deeper",
            items: [
              { text: "System architecture", link: "/architecture" },
              { text: "Security model", link: "/threat-model" },
            ],
          },
        ],
        "/console/": [
          {
            text: "Using the console",
            items: [
              { text: "Console overview", link: "/console/" },
              { text: "Runs, prompts, and controls", link: "/console/runs-and-prompts" },
              { text: "Dialogs and approvals", link: "/console/dialogs-and-approvals" },
              { text: "Workflow dashboard", link: "/console/workflow-dashboard" },
              { text: "Checkpoints and resume", link: "/console/checkpoints-and-resume" },
              { text: "Results and finishing", link: "/console/results-and-finishing" },
            ],
          },
        ],
        "/deployment/": [
          {
            text: "Deployment",
            items: [
              { text: "Deployment overview", link: "/deployment/" },
              { text: "Production deployment", link: "/deployment/production" },
              { text: "GitHub setup", link: "/deployment/github-setup" },
              { text: "Jira intake setup", link: "/deployment/jira-setup" },
              { text: "Roles and security", link: "/deployment/security-and-roles" },
            ],
          },
          {
            text: "Operations",
            items: [
              { text: "Configuration reference", link: "/reference/configuration" },
              { text: "Operations runbook", link: "/operations" },
              { text: "Backup, retention, rotation", link: "/deployment/backup-and-retention" },
              { text: "Troubleshooting", link: "/deployment/troubleshooting" },
            ],
          },
        ],
        "/operations": [
          {
            text: "Deployment",
            items: [
              { text: "Deployment overview", link: "/deployment/" },
              { text: "Production deployment", link: "/deployment/production" },
              { text: "GitHub setup", link: "/deployment/github-setup" },
              { text: "Jira intake setup", link: "/deployment/jira-setup" },
              { text: "Roles and security", link: "/deployment/security-and-roles" },
            ],
          },
          {
            text: "Operations",
            items: [
              { text: "Configuration reference", link: "/reference/configuration" },
              { text: "Operations runbook", link: "/operations" },
              { text: "Backup, retention, rotation", link: "/deployment/backup-and-retention" },
              { text: "Troubleshooting", link: "/deployment/troubleshooting" },
            ],
          },
        ],
        "/reference/": [
          {
            text: "Protocol v1",
            items: [
              { text: "Reference overview", link: "/reference/" },
              { text: "Protocol model", link: "/reference/protocol" },
              { text: "Commands", link: "/reference/commands" },
              { text: "Events", link: "/reference/events" },
              { text: "Runner relay", link: "/reference/relay" },
            ],
          },
          {
            text: "Service interfaces",
            items: [
              { text: "HTTP API", link: "/reference/http-api" },
              { text: "Authorization and lifecycle", link: "/reference/authorization" },
              { text: "CLI reference", link: "/reference/cli" },
              { text: "Configuration", link: "/reference/configuration" },
              { text: "Errors and limits", link: "/reference/errors-and-limits" },
            ],
          },
        ],
        "/development/": [
          {
            text: "Development",
            items: [
              { text: "Development overview", link: "/development/" },
              { text: "Repository layout", link: "/development/repository" },
              { text: "Testing and quality gates", link: "/development/testing" },
              { text: "Documentation site", link: "/development/documentation" },
            ],
          },
          {
            text: "Project evidence",
            items: [
              { text: "Architecture", link: "/architecture" },
              { text: "Threat model", link: "/threat-model" },
              { text: "Verification evidence", link: "/verification/" },
              { text: "Run history design (AAC-14)", link: "/superpowers/specs/2026-12-31-aac-14-run-history-design" },
              { text: "Run history plan (AAC-14)", link: "/superpowers/plans/2026-12-31-aac-14-run-history" },
              { text: "PR feedback design (AAC-17)", link: "/superpowers/specs/2027-01-01-aac-17-pr-feedback-loop-design" },
              { text: "PR feedback plan (AAC-17)", link: "/superpowers/plans/2027-01-01-aac-17-pr-feedback-loop" },
              { text: "Recovery design (AAC-17)", link: "/superpowers/specs/2027-01-02-aac-17-recovery-design" },
              { text: "Recovery plan (AAC-17)", link: "/superpowers/plans/2027-01-02-aac-17-recovery" },
            ],
          },
        ],
        "/architecture": [
          {
            text: "Architecture & security",
            items: [
              { text: "System architecture", link: "/architecture" },
              { text: "Threat model", link: "/threat-model" },
              { text: "Roles and security", link: "/deployment/security-and-roles" },
              { text: "Operations runbook", link: "/operations" },
            ],
          },
          {
            text: "Verification evidence",
            collapsed: true,
            items: [
              { text: "Overview", link: "/verification/" },
              { text: "Phase 1 — local Pi RPC", link: "/verification/phase-1" },
              { text: "Phase 1 session notes", link: "/verification/phase-1-session-notes" },
              { text: "Phase 2 — Actions connectivity", link: "/verification/phase-2" },
              { text: "Phase 3 — workflow dashboard", link: "/verification/phase-3" },
              { text: "Phase 4 — production hardening", link: "/verification/phase-4" },
              { text: "Phase 5 — production operations", link: "/verification/phase-5" },
              { text: "Factory bootstrap (Plan 1)", link: "/verification/factory-bootstrap" },
              { text: "Secure publication (Plan 2)", link: "/verification/secure-publication" },
              { text: "Jira intake (Plan 3)", link: "/verification/jira-intake" },
              { text: "Jira lifecycle sync (Plan 4)", link: "/verification/jira-software-factory" },
              { text: "Readiness 1 — terminal outcomes", link: "/verification/terminal-outcome-consistency" },
              { text: "Readiness 1 — publication runtime fixes", link: "/verification/publication-runtime-fixes" },
              { text: "Readiness 2 — VPC release & ingress", link: "/verification/production-readiness-phase-2-vpc-release" },
              { text: "Readiness 3 — hosted publication", link: "/verification/production-readiness-phase-3-hosted-publication" },
              { text: "Readiness 4 — Jira rollout & cutover", link: "/verification/production-readiness-phase-4-jira-rollout" },
            ],
          },
        ],
        "/threat-model": [
          {
            text: "Architecture & security",
            items: [
              { text: "System architecture", link: "/architecture" },
              { text: "Threat model", link: "/threat-model" },
              { text: "Roles and security", link: "/deployment/security-and-roles" },
              { text: "Operations runbook", link: "/operations" },
            ],
          },
          {
            text: "Verification evidence",
            collapsed: true,
            items: [
              { text: "Overview", link: "/verification/" },
              { text: "Phase 1 — local Pi RPC", link: "/verification/phase-1" },
              { text: "Phase 1 session notes", link: "/verification/phase-1-session-notes" },
              { text: "Phase 2 — Actions connectivity", link: "/verification/phase-2" },
              { text: "Phase 3 — workflow dashboard", link: "/verification/phase-3" },
              { text: "Phase 4 — production hardening", link: "/verification/phase-4" },
              { text: "Phase 5 — production operations", link: "/verification/phase-5" },
              { text: "Factory bootstrap (Plan 1)", link: "/verification/factory-bootstrap" },
              { text: "Secure publication (Plan 2)", link: "/verification/secure-publication" },
              { text: "Jira intake (Plan 3)", link: "/verification/jira-intake" },
              { text: "Jira lifecycle sync (Plan 4)", link: "/verification/jira-software-factory" },
              { text: "Readiness 1 — terminal outcomes", link: "/verification/terminal-outcome-consistency" },
              { text: "Readiness 1 — publication runtime fixes", link: "/verification/publication-runtime-fixes" },
              { text: "Readiness 2 — VPC release & ingress", link: "/verification/production-readiness-phase-2-vpc-release" },
              { text: "Readiness 3 — hosted publication", link: "/verification/production-readiness-phase-3-hosted-publication" },
              { text: "Readiness 4 — Jira rollout & cutover", link: "/verification/production-readiness-phase-4-jira-rollout" },
            ],
          },
        ],
        "/verification/": [
          {
            text: "Verification evidence",
            items: [
              { text: "Overview", link: "/verification/" },
              { text: "Phase 1 — local Pi RPC", link: "/verification/phase-1" },
              { text: "Phase 1 session notes", link: "/verification/phase-1-session-notes" },
              { text: "Phase 2 — Actions connectivity", link: "/verification/phase-2" },
              { text: "Phase 3 — workflow dashboard", link: "/verification/phase-3" },
              { text: "Phase 4 — production hardening", link: "/verification/phase-4" },
              { text: "Phase 5 — production operations", link: "/verification/phase-5" },
              { text: "Factory bootstrap (Plan 1)", link: "/verification/factory-bootstrap" },
              { text: "Secure publication (Plan 2)", link: "/verification/secure-publication" },
              { text: "Jira intake (Plan 3)", link: "/verification/jira-intake" },
              { text: "Jira lifecycle sync (Plan 4)", link: "/verification/jira-software-factory" },
              { text: "Readiness 1 — terminal outcomes", link: "/verification/terminal-outcome-consistency" },
              { text: "Readiness 1 — publication runtime fixes", link: "/verification/publication-runtime-fixes" },
              { text: "Readiness 2 — VPC release & ingress", link: "/verification/production-readiness-phase-2-vpc-release" },
              { text: "Readiness 3 — hosted publication", link: "/verification/production-readiness-phase-3-hosted-publication" },
              { text: "Readiness 4 — Jira rollout & cutover", link: "/verification/production-readiness-phase-4-jira-rollout" },
            ],
          },
          {
            text: "Architecture & security",
            items: [
              { text: "System architecture", link: "/architecture" },
              { text: "Threat model", link: "/threat-model" },
              { text: "Operations runbook", link: "/operations" },
            ],
          },
        ],
      },
      search: {
        provider: "local",
        options: {
          detailedView: true,
        },
      },
      outline: {
        level: [2, 3],
        label: "On this page",
      },
      docFooter: {
        prev: "Previous page",
        next: "Next page",
      },
      editLink: {
        pattern: `${repository}/edit/main/docs/:path`,
        text: "Edit this page on GitHub",
      },
      lastUpdated: {
        text: "Last updated",
        formatOptions: {
          dateStyle: "medium",
          timeStyle: "short",
        },
      },
      notFound: {
        title: "Page not found",
        quote: "That route is not part of the console documentation.",
        linkLabel: "Return to the documentation home",
        linkText: "Go home",
      },
      footer: {
        message:
          "Agent Actions Console documentation. Supervise carefully: never point runs at untrusted or valuable repositories.",
        copyright: "Built with VitePress.",
      },
    },
    mermaid: {
      theme: "base",
      themeVariables: {
        primaryColor: "#d9f5f0",
        primaryTextColor: "#102a2a",
        primaryBorderColor: "#0b6b63",
        lineColor: "#48706d",
        secondaryColor: "#e8eef8",
        tertiaryColor: "#f5f7fa",
        fontFamily: "ui-sans-serif, system-ui, sans-serif",
      },
      flowchart: {
        curve: "basis",
        htmlLabels: true,
      },
    },
    vite: {
      optimizeDeps: {
        // Prebundle Mermaid and its mixed ESM/CommonJS dependency graph for dev.
        include: ["mermaid"],
      },
    },
  }),
);
