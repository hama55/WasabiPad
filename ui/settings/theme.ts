export const THEME_STORAGE_KEY = "theme";

export const THEMES = ["dark", "light"] as const;
export type Theme = (typeof THEMES)[number];
export const THEME_LABELS: Record<Theme, string> = { dark: "ダーク", light: "ライト" };

export function normalizeTheme(value: string | null): Theme {
  return value === "light" ? "light" : "dark";
}

export function currentTheme(root: HTMLElement = document.documentElement): Theme {
  return normalizeTheme(root.getAttribute("data-theme"));
}

export function applyTheme(
  theme: string | null = localStorage.getItem(THEME_STORAGE_KEY),
  root: HTMLElement = document.documentElement,
): Theme {
  const value = normalizeTheme(theme);
  root.setAttribute("data-theme", value);
  localStorage.setItem(THEME_STORAGE_KEY, value);
  return value;
}
