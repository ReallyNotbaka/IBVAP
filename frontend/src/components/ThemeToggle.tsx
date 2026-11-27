import { useState, useEffect } from "react";
import { flushSync } from "react-dom";

interface ThemeToggleProps {
  idPrefix?: string;
  className?: string;
}

export function ThemeToggle({ idPrefix = "header", className = "" }: ThemeToggleProps) {
  const [isDark, setIsDark] = useState(() => {
    if (typeof window === "undefined") return false;
    const saved = localStorage.getItem("ibvap-theme");
    if (saved) return saved === "dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add("dark");
      root.dataset.theme = "dark";
    } else {
      root.classList.remove("dark");
      root.dataset.theme = "light";
    }
  }, [isDark]);

  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === "ibvap-theme") {
        setIsDark(e.newValue === "dark");
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const toggleTheme = () => {
    const next = !isDark;
    flushSync(() => setIsDark(next));
    const root = document.documentElement;
    if (next) {
      root.classList.add("dark");
      root.dataset.theme = "dark";
    } else {
      root.classList.remove("dark");
      root.dataset.theme = "light";
    }
    try {
      localStorage.setItem("ibvap-theme", next ? "dark" : "light");
    } catch {
      // Ignore storage failures in private browsing
    }
  };

  const maskId = `theme-moon-mask-${idPrefix}`;

  return (
    <button
      type="button"
      onClick={toggleTheme}
      data-testid="theme-toggle"
      className={className || "ui-btn ui-btn-compact ui-btn-icon"}
      title={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
      aria-label={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
    >
      <svg
        viewBox="0 0 24 24"
        width="15"
        height="15"
        className="w-3.5 h-3.5"
        aria-hidden="true"
        style={{
          transform: isDark ? "rotate(32deg)" : "rotate(0deg)",
          transition: "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)",
        }}
      >
        <mask id={maskId}>
          <rect x="0" y="0" width="100%" height="100%" fill="white" />
          <circle cx={isDark ? "17" : "26"} cy={isDark ? "8" : "-6"} r="6" fill="black" />
        </mask>

        <circle
          cx="12"
          cy="12"
          r={isDark ? "6" : "4.5"}
          fill="currentColor"
          mask={`url(#${maskId})`}
        />

        <g
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          style={{
            opacity: isDark ? 0 : 1,
            transform: isDark ? "scale(0.3)" : "scale(1)",
            transformOrigin: "center",
            transition: "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 140ms ease-out",
          }}
        >
          <line x1="12" y1="1.5" x2="12" y2="3.5" />
          <line x1="12" y1="20.5" x2="12" y2="22.5" />
          <line x1="4.5" y1="4.5" x2="6" y2="6" />
          <line x1="18" y1="18" x2="19.5" y2="19.5" />
          <line x1="1.5" y1="12" x2="3.5" y2="12" />
          <line x1="20.5" y1="12" x2="22.5" y2="12" />
          <line x1="4.5" y1="19.5" x2="6" y2="18" />
          <line x1="18" y1="6" x2="19.5" y2="4.5" />
        </g>
      </svg>
    </button>
  );
}
