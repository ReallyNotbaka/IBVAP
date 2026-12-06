import { useState, useEffect } from "react";
import { flushSync } from "react-dom";
import { GlassButton, GlassButtonGroupItem } from "@/components/liquid-glass";
import {
  getThemePreference,
  resolveIsDark,
  setThemePreference,
  subscribeThemeChange,
  syncColorSchemeDom,
} from "../lib/theme";

interface ThemeToggleProps {
  idPrefix?: string;
  className?: string;
  inGroup?: boolean;
}

export function ThemeToggle({ idPrefix = "header", className = "", inGroup = false }: ThemeToggleProps) {
  const [isDark, setIsDark] = useState(() => resolveIsDark(getThemePreference()));

  useEffect(() => {
    syncColorSchemeDom(getThemePreference());
    return subscribeThemeChange((_pref, nextDark) => {
      setIsDark(nextDark);
    });
  }, []);

  const toggleTheme = () => {
    const nextDark = !isDark;
    flushSync(() => setIsDark(nextDark));
    setThemePreference(nextDark ? "dark" : "light");
  };

  const maskId = `theme-moon-mask-${idPrefix}`;

  const iconSvg = (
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
  );

  if (inGroup) {
    return (
      <GlassButtonGroupItem
        type="button"
        onClick={toggleTheme}
        data-testid="theme-toggle"
        className={`w-8 !px-0 ${className}`}
        title={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
        aria-label={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
      >
        {iconSvg}
      </GlassButtonGroupItem>
    );
  }

  return (
    <GlassButton
      type="button"
      size="sm"
      material="clear"
      onClick={toggleTheme}
      data-testid="theme-toggle"
      className={className || "w-8 !px-0"}
      title={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
      aria-label={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
    >
      {iconSvg}
    </GlassButton>
  );
}
