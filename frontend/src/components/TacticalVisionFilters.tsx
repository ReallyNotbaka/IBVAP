import { memo } from "react";

export type TacticalVisionMode = "normal" | "white-hot" | "black-hot" | "ironbow" | "defog";

export function getTacticalFilterStyle(mode: TacticalVisionMode): React.CSSProperties {
  switch (mode) {
    case "white-hot":
      return { filter: "grayscale(100%) contrast(220%) brightness(115%)" };
    case "black-hot":
      return { filter: "grayscale(100%) invert(100%) contrast(220%) brightness(110%)" };
    case "ironbow":
      return { filter: "url(#tactical-ironbow-filter) contrast(150%) brightness(105%)" };
    case "defog":
      return { filter: "contrast(180%) saturate(140%) brightness(105%)" };
    case "normal":
    default:
      return {};
  }
}

export const TacticalVisionSVGDefs = memo(function TacticalVisionSVGDefs() {
  return (
    <svg className="absolute w-0 h-0 pointer-events-none" aria-hidden="true">
      <defs>
        <filter id="tactical-ironbow-filter" colorInterpolationFilters="sRGB">
          <feColorMatrix
            type="matrix"
            values="
              0.299 0.587 0.114 0 0
              0.299 0.587 0.114 0 0
              0.299 0.587 0.114 0 0
              0     0     0     1 0
            "
          />
          <feComponentTransfer>
            <feFuncR type="table" tableValues="0.0 0.05 0.3 0.7 0.95 1.0 1.0 1.0" />
            <feFuncG type="table" tableValues="0.0 0.0 0.0 0.1 0.45 0.85 1.0 1.0" />
            <feFuncB type="table" tableValues="0.4 0.6 0.45 0.05 0.0 0.0 0.5 1.0" />
          </feComponentTransfer>
        </filter>
      </defs>
    </svg>
  );
});

export interface TacticalVisionSelectorProps {
  mode: TacticalVisionMode;
  onChange: (mode: TacticalVisionMode) => void;
}

export const TacticalVisionSelector = memo(function TacticalVisionSelector({
  mode,
  onChange,
}: TacticalVisionSelectorProps) {
  const modes: { id: TacticalVisionMode; label: string; tag: string }[] = [
    { id: "normal", label: "Normal (RGB)", tag: "RGB" },
    { id: "white-hot", label: "White-Hot FLIR", tag: "W-HOT" },
    { id: "black-hot", label: "Black-Hot FLIR", tag: "B-HOT" },
    { id: "ironbow", label: "Ironbow Thermal", tag: "IRON" },
    { id: "defog", label: "Tactical Defog", tag: "DEFOG" },
  ];

  return (
    <div
      className="flex items-center rounded-[var(--r-badge)] bg-[#090c0e]/90 border border-white/20 p-0.5 shrink-0"
      onClick={(e) => e.stopPropagation()}
      title="Tactical Vision Enhancement Mode"
    >
      {modes.map((m) => {
        const active = mode === m.id;
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => onChange(m.id)}
            className={`px-1.5 sm:px-2 py-0.5 text-[10px] font-mono font-semibold rounded-[3px] transition-colors cursor-pointer whitespace-nowrap ${
              active
                ? "bg-[#f1f4f3] text-[#090c0e]"
                : "text-[#c4cdc9] hover:text-white hover:bg-white/10"
            }`}
            aria-label={`Select ${m.label}`}
          >
            {m.tag}
          </button>
        );
      })}
    </div>
  );
});
