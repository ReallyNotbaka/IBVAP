export type ThemePreference = "system" | "light" | "dark";

const THEME_STORAGE_KEY = "ibvap-theme";
const THEME_EVENT = "ibvap-theme-change";

export function getThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return "system";
}

export function resolveIsDark(pref: ThemePreference = getThemePreference()): boolean {
  if (pref === "dark") return true;
  if (pref === "light") return false;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function syncColorSchemeDom(pref: ThemePreference): boolean {
  const isDark = resolveIsDark(pref);
  const root = document.documentElement;
  if (isDark) {
    root.classList.add("dark");
    root.dataset.theme = "dark";
  } else {
    root.classList.remove("dark");
    root.dataset.theme = "light";
  }
  root.dataset.themePreference = pref;

  let meta = document.querySelector('meta[name="color-scheme"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "color-scheme");
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", pref === "system" ? "light dark" : pref);
  return isDark;
}

export function setThemePreference(pref: ThemePreference): boolean {
  try {
    if (pref === "system") {
      localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      localStorage.setItem(THEME_STORAGE_KEY, pref);
    }
  } catch {
    // Ignore storage failures in private browsing.
  }
  const isDark = syncColorSchemeDom(pref);
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { pref, isDark } }));
  return isDark;
}

export function subscribeThemeChange(
  listener: (pref: ThemePreference, isDark: boolean) => void
): () => void {
  const notify = () => {
    const pref = getThemePreference();
    const isDark = syncColorSchemeDom(pref);
    listener(pref, isDark);
  };

  const handleStorage = (e: StorageEvent) => {
    if (e.key === THEME_STORAGE_KEY) notify();
  };
  const handleCustom = () => notify();
  const mq = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
  const handleMedia = () => {
    if (getThemePreference() === "system") notify();
  };

  window.addEventListener("storage", handleStorage);
  window.addEventListener(THEME_EVENT, handleCustom);
  mq?.addEventListener("change", handleMedia);

  return () => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(THEME_EVENT, handleCustom);
    mq?.removeEventListener("change", handleMedia);
  };
}
