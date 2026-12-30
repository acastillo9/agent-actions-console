import { useRef, useSyncExternalStore } from "react";
import type { ComponentType, KeyboardEvent, ReactElement } from "react";
import { getThemePreference, setThemePreference, subscribeTheme } from "../state/theme";
import type { ThemePreference } from "../state/theme";
import { Monitor, Moon, Sun } from "./Icons";
import type { IconProps } from "./Icons";

export interface ThemeToggleProps {
  className?: string;
}

interface ThemeOption {
  readonly value: ThemePreference;
  readonly label: string;
  readonly ariaLabel: string;
  readonly Icon: ComponentType<IconProps>;
}

const THEME_OPTIONS: readonly ThemeOption[] = [
  { value: "system", label: "System", ariaLabel: "System theme", Icon: Monitor },
  { value: "light", label: "Light", ariaLabel: "Light theme", Icon: Sun },
  { value: "dark", label: "Dark", ariaLabel: "Dark theme", Icon: Moon },
];

export function ThemeToggle(props?: ThemeToggleProps): ReactElement {
  const preference = useSyncExternalStore(
    subscribeTheme,
    getThemePreference,
    getThemePreference,
  );
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const groupClassName = props?.className ? `theme-toggle ${props.className}` : "theme-toggle";

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }

    let nextIndex: number | null = null;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (currentIndex + 1) % THEME_OPTIONS.length;
        break;
      case "ArrowLeft":
        nextIndex = (currentIndex - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = THEME_OPTIONS.length - 1;
        break;
      default:
        return;
    }

    const nextOption = THEME_OPTIONS[nextIndex];
    if (!nextOption) {
      return;
    }
    event.preventDefault();
    setThemePreference(nextOption.value);
    buttonRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      role="group"
      aria-label="Theme preference"
      data-testid="theme-toggle"
      className={groupClassName}
    >
      {THEME_OPTIONS.map((option, index) => {
        const active = preference === option.value;
        const { Icon } = option;
        return (
          <button
            key={option.value}
            ref={(element) => {
              buttonRefs.current[index] = element;
            }}
            type="button"
            aria-label={option.ariaLabel}
            aria-pressed={active}
            data-testid={`theme-option-${option.value}`}
            className={
              active ? "theme-toggle-button theme-toggle-button-active" : "theme-toggle-button"
            }
            onClick={() => setThemePreference(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            <Icon />
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
