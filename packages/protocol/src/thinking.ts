import { z } from "zod";

/** Pi CLI `--thinking` / reasoning effort levels in ascending order. */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const ThinkingLevelSchema = z.enum(THINKING_LEVELS);

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && THINKING_LEVEL_SET.has(value);
}

const KNOWN_MODEL_THINKING_LEVELS: Readonly<Record<string, readonly ThinkingLevel[]>> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max"],
  "kimi-k3.1-pro": ["low", "high", "max"],
  "deepseek-v4.1-flash": ["low", "high", "max"],
};

/**
 * Returns the Pi-supported thinking levels for known allowlisted models, or all
 * Pi thinking levels for unrecognized/custom model identifiers.
 */
export function getSupportedThinkingLevels(model: string): readonly ThinkingLevel[] {
  const trimmed = model.trim().toLowerCase();
  if (trimmed.length === 0) return THINKING_LEVELS;
  const slashIndex = trimmed.lastIndexOf("/");
  const withoutProvider = slashIndex === -1 ? trimmed : trimmed.slice(slashIndex + 1);
  const colonIndex = withoutProvider.indexOf(":");
  const baseId = colonIndex === -1 ? withoutProvider : withoutProvider.slice(0, colonIndex);
  return KNOWN_MODEL_THINKING_LEVELS[baseId] ?? THINKING_LEVELS;
}
