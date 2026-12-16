// Dark is the default for the timing board. System follows the OS even as it changes.
import { useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";

const STORE_KEY = "slopboard.theme.v1";

function stored(): ThemeChoice {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw === "system" || raw === "light") return raw;
  } catch {
    // Local storage can be disabled.
  }
  return "dark";
}

export function applyTheme(choice: ThemeChoice = stored()): void {
  document.documentElement.dataset.theme = choice;
  const lightColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][media]');
  if (lightColor)
    lightColor.media = choice === "system" ? "(prefers-color-scheme: light)" : choice === "light" ? "all" : "not all";
}

export function useTheme(): [ThemeChoice, (choice: ThemeChoice) => void] {
  const [choice, setChoice] = useState(stored);
  return [
    choice,
    (next) => {
      setChoice(next);
      applyTheme(next);
      try {
        localStorage.setItem(STORE_KEY, next);
      } catch {
        // Keep the choice for the current page.
      }
    },
  ];
}
