"use client";

import React, { useState } from "react";
import {
  Star,
  Zap,
  Heart,
  ChevronRight,
  ArrowRight,
  Check,
  Share,
  TrendingUp,
  Image as ImageIcon,
  Play,
} from "lucide-react";

const ACCENT = "#907AA9";
const ACCENT_BG = "rgba(144, 122, 169, 0.12)";

const PALETTE: Record<string, string> = {
  gray: "#6E6A86",
  blue: "#286983",
  red: "#B4637A",
  amber: "#EA9D34",
  green: "#3E8F8F",
  teal: "#56949F",
  purple: "#907AA9",
  pink: "#D7827E",
};

function resolveColor(color?: string): string {
  if (!color || color === "accent") return ACCENT;
  return PALETTE[color] ?? ACCENT;
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: 14,
        background: "var(--bg-surface)",
        padding: "16px 20px",
        margin: "12px 0 16px",
        maxWidth: 380,
      }}
    >
      {children}
    </div>
  );
}

function BadgePreview({
  label = "New",
  variant = "default",
  color,
}: {
  label?: string;
  variant?: "default" | "outline";
  color?: string;
}) {
  const c = resolveColor(color);
  const isOutline = variant === "outline";
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "2px 8px",
        borderRadius: 99,
        fontSize: 12,
        fontWeight: 600,
        lineHeight: "18px",
        border: isOutline ? `1px solid ${c}` : "1px solid transparent",
        background: isOutline ? "transparent" : `${c}20`,
        color: c,
      }}
    >
      {label}
    </span>
  );
}

function ButtonPreview({
  label = "Button",
  variant = "secondary",
  icon,
  accent = ACCENT,
}: {
  label?: string;
  variant?: "primary" | "secondary";
  icon?: string;
  accent?: string;
}) {
  const [pressed, setPressed] = useState(false);
  const isPrimary = variant === "primary";
  return (
    <button
      type="button"
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "8px 16px",
        borderRadius: 10,
        border: isPrimary ? "none" : `1.5px solid ${accent}`,
        background: isPrimary ? accent : "transparent",
        color: isPrimary ? "#fff" : accent,
        fontWeight: 600,
        fontSize: 14,
        cursor: "pointer",
        lineHeight: "20px",
        transition: "opacity 0.1s, transform 0.1s",
        opacity: pressed ? 0.7 : 1,
        transform: pressed ? "scale(0.97)" : "scale(1)",
      }}
    >
      {icon === "share" && <Share size={14} />}
      {label}
    </button>
  );
}

function TextPreview({
  content = "Hello world",
  size = "md",
  weight = "normal",
  align = "left",
}: {
  content?: string;
  size?: "md" | "sm";
  weight?: "bold" | "normal";
  align?: "left" | "center" | "right";
}) {
  return (
    <div
      style={{
        fontSize: size === "sm" ? 13 : 15,
        fontWeight: weight === "bold" ? 700 : 400,
        textAlign: align,
        color: size === "sm" ? "var(--text-muted)" : "var(--text-primary)",
      }}
    >
      {content}
    </div>
  );
}

function InputPreview({
  label,
  placeholder = "Type here...",
}: {
  label?: string;
  placeholder?: string;
}) {
  const id = React.useId();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {label && (
        <label
          htmlFor={id}
          style={{ fontSize: 13, fontWeight: 500, color: "var(--text-secondary)" }}
        >
          {label}
        </label>
      )}
      <input
        id={id}
        placeholder={placeholder}
        style={{
          padding: "8px 12px",
          borderRadius: 8,
          border: "1px solid var(--border)",
          background: "var(--input-bg)",
          color: "var(--text-primary)",
          fontSize: 14,
          outline: "none",
          width: "100%",
        }}
      />
    </div>
  );
}

function SliderPreview({
  label,
  min = 0,
  max = 100,
  defaultValue,
}: {
  label?: string;
  min?: number;
  max?: number;
  defaultValue?: number;
}) {
  const val = defaultValue ?? Math.round((min + max) / 2);
  const pct = ((val - min) / (max - min)) * 100;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {label && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          <span style={{ fontWeight: 500 }}>{label}</span>
          <span>{val}</span>
        </div>
      )}
      <div
        style={{
          position: "relative",
          height: 6,
          borderRadius: 3,
          background: "var(--border)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            height: "100%",
            width: `${pct}%`,
            borderRadius: 3,
            background: ACCENT,
          }}
        />
      </div>
    </div>
  );
}

function SwitchPreview({
  label,
  defaultChecked = false,
}: {
  label?: string;
  defaultChecked?: boolean;
}) {
  const [on, setOn] = useState(defaultChecked);
  return (
    <div
      style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}
    >
      {label && (
        <span style={{ fontSize: 14, color: "var(--text-primary)" }}>{label}</span>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label ?? "Toggle"}
        onClick={() => setOn(!on)}
        style={{
          width: 42,
          height: 24,
          borderRadius: 12,
          border: "none",
          background: on ? ACCENT : "var(--border)",
          cursor: "pointer",
          position: "relative",
          transition: "background 0.15s",
          flexShrink: 0,
        }}
      >
        <div
          style={{
            position: "absolute",
            top: 2,
            left: on ? 20 : 2,
            width: 20,
            height: 20,
            borderRadius: 10,
            background: "#fff",
            transition: "left 0.15s",
            boxShadow: "0 1px 3px rgba(0,0,0,0.15)",
          }}
        />
      </button>
    </div>
  );
}

function ToggleGroupPreview({
  options = ["Option A", "Option B"],
  defaultValue,
}: {
  options?: string[];
  defaultValue?: string;
}) {
  const [selected, setSelected] = useState<string | null>(defaultValue ?? null);
  return (
    <div style={{ display: "flex", gap: 8 }}>
      {options.map((opt) => {
        const active = selected === opt;
        return (
          <button
            key={opt}
            type="button"
            onClick={() => setSelected(active ? null : opt)}
            style={{
              flex: 1,
              padding: "8px 12px",
              borderRadius: 10,
              border: `1.5px solid ${active ? ACCENT : "var(--border)"}`,
              background: active ? ACCENT_BG : "var(--input-bg, transparent)",
              color: active ? ACCENT : "var(--text-primary)",
              fontWeight: 600,
              fontSize: 13,
              cursor: "pointer",
              transition: "all 0.1s",
            }}
          >
            {opt}
          </button>
        );
      })}
    </div>
  );
}

function ProgressPreview({
  value = 65,
  max = 100,
  label,
}: {
  value?: number;
  max?: number;
  label?: string;
}) {
  const pct = (value / max) * 100;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {label && (
        <span style={{ fontSize: 13, fontWeight: 500, color: "var(--text-secondary)" }}>
          {label}
        </span>
      )}
      <div
        style={{
          height: 8,
          borderRadius: 4,
          background: "var(--border)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${pct}%`,
            borderRadius: 4,
            background: ACCENT,
            transition: "width 0.3s",
          }}
        />
      </div>
    </div>
  );
}

function SeparatorPreview() {
  return (
    <hr
      style={{
        border: "none",
        borderTop: "1px solid var(--border)",
        margin: "4px 0",
      }}
    />
  );
}

function IconPreview() {
  const icons = [
    { Icon: ArrowRight, name: "arrow-right" },
    { Icon: Check, name: "check" },
    { Icon: Heart, name: "heart" },
    { Icon: Star, name: "star" },
    { Icon: Zap, name: "zap" },
    { Icon: Share, name: "share" },
    { Icon: Play, name: "play" },
    { Icon: ChevronRight, name: "chevron-right" },
  ];
  return (
    <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
      {icons.map(({ Icon, name }) => (
        <div
          key={name}
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 4,
          }}
        >
          <Icon size={20} color={ACCENT} />
          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>{name}</span>
        </div>
      ))}
    </div>
  );
}

function ImagePreview({ aspect = "16:9" }: { aspect?: string }) {
  const ratioMap: Record<string, number> = {
    "1:1": 1,
    "16:9": 9 / 16,
    "4:3": 3 / 4,
    "9:16": 16 / 9,
    "4:1": 1 / 4,
  };
  const ratio = ratioMap[aspect] ?? 9 / 16;
  return (
    <div
      style={{
        width: "100%",
        paddingBottom: `${ratio * 100}%`,
        borderRadius: 8,
        background: "var(--bg-hover)",
        position: "relative",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "var(--text-muted)",
        }}
      >
        <ImageIcon size={32} strokeWidth={1.5} />
      </div>
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          padding: "28px 12px 10px",
          color: "#fff",
          background: "linear-gradient(to top, rgba(0,0,0,0.72), rgba(0,0,0,0))",
        }}
      >
        <div style={{ fontSize: 13, lineHeight: "18px", fontWeight: 700 }}>
          Trending now
        </div>
        <div style={{ fontSize: 12, lineHeight: "16px", opacity: 0.85 }}>
          Compact image overlay
        </div>
      </div>
    </div>
  );
}

function TrendingMedia() {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 28,
        height: 28,
        color: resolveColor("green"),
      }}
    >
      <TrendingUp size={20} />
    </div>
  );
}

function ItemPreview({
  title = "Item title",
  description,
  media,
  children,
}: {
  title?: string;
  description?: string;
  media?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      {media && <div style={{ flexShrink: 0 }}>{media}</div>}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text-primary)" }}>
          {title}
        </div>
        {description && (
          <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
            {description}
          </div>
        )}
      </div>
      {children && <div style={{ flexShrink: 0 }}>{children}</div>}
    </div>
  );
}

function ItemGroupPreview() {
  const items = [
    { title: "First place", description: "Alice" },
    { title: "Second place", description: "Bob" },
    { title: "Third place", description: "Charlie" },
  ];
  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: 10,
        overflow: "hidden",
      }}
    >
      {items.map((item, i) => (
        <div
          key={item.title}
          style={{
            padding: "10px 14px",
            borderTop: i > 0 ? "1px solid var(--border)" : "none",
          }}
        >
          <ItemPreview title={item.title} description={item.description} />
        </div>
      ))}
    </div>
  );
}

function StackPreview() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div
        style={{
          padding: "8px 12px",
          borderRadius: 6,
          background: "var(--bg-hover)",
          fontSize: 13,
          color: "var(--text-muted)",
          textAlign: "center",
        }}
      >
        Child 1
      </div>
      <div
        style={{
          padding: "8px 12px",
          borderRadius: 6,
          background: "var(--bg-hover)",
          fontSize: 13,
          color: "var(--text-muted)",
          textAlign: "center",
        }}
      >
        Child 2
      </div>
      <div
        style={{
          padding: "8px 12px",
          borderRadius: 6,
          background: "var(--bg-hover)",
          fontSize: 13,
          color: "var(--text-muted)",
          textAlign: "center",
        }}
      >
        Child 3
      </div>
    </div>
  );
}

function PaginatorPreview() {
  const [page, setPage] = useState(0);
  const pages = ["Step 1", "Step 2", "Step 3"];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div
        style={{
          minHeight: 64,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 8,
          background: "var(--bg-hover)",
          color: "var(--text-primary)",
          fontSize: 14,
          fontWeight: 600,
        }}
      >
        {pages[page]}
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <button
          type="button"
          aria-label="Previous page"
          disabled={page === 0}
          onClick={() => setPage((value) => Math.max(value - 1, 0))}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--bg-surface)",
            color: "var(--text-primary)",
            opacity: page === 0 ? 0.35 : 1,
          }}
        >
          ‹
        </button>
        <div style={{ display: "flex", gap: 6 }}>
          {pages.map((_, index) => (
            <span
              key={index}
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                background: index === page ? ACCENT : "var(--border)",
              }}
            />
          ))}
        </div>
        <button
          type="button"
          aria-label="Next page"
          disabled={page === pages.length - 1}
          onClick={() => setPage((value) => Math.min(value + 1, pages.length - 1))}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--bg-surface)",
            color: "var(--text-primary)",
            opacity: page === pages.length - 1 ? 0.35 : 1,
          }}
        >
          ›
        </button>
      </div>
    </div>
  );
}

type ElementType =
  | "badge"
  | "canvas"
  | "button"
  | "icon"
  | "image"
  | "item"
  | "item_group"
  | "paginator"
  | "progress"
  | "separator"
  | "stack"
  | "text"
  | "input"
  | "slider"
  | "switch"
  | "toggle_group";

/**
 * A small scene showing every draw op — ground, a moving body, a guide line,
 * and a label — plus the two on-surface controls. Rendered the same way the
 * real component renders, as SVG over a logical viewBox, so the preview cannot
 * drift from the component.
 */
/**
 * An 8x8 coin, encoded the way a renderer encodes an inline sprite: indexed
 * pixels expanded to a PNG. Inlined here as the finished data URI so the
 * preview stays a static component.
 */
const COIN_SPRITE =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" shape-rendering="crispEdges">` +
      [
        "00333300",
        "03211330",
        "32111233",
        "32111233",
        "32111233",
        "33112233",
        "03323430",
        "00344400",
      ]
        .flatMap((row, y) =>
          row.split("").map((p, x) =>
            p === "0"
              ? ""
              : `<rect x="${x}" y="${y}" width="1" height="1" fill="${{ "1": "#FFF3C4", "2": "#FFC93C", "3": "#C98A0E", "4": "#7A5200" }[p]}"/>`,
          ),
        )
        .join("") +
      `</svg>`,
  );

function CanvasPreview() {
  return (
    <svg
      viewBox="0 0 320 160"
      preserveAspectRatio="xMidYMid meet"
      style={{
        width: "100%",
        height: "auto",
        display: "block",
        borderRadius: 8,
        background: PALETTE.gray ?? "rgba(128,128,128,0.15)",
      }}
      role="img"
      aria-label="canvas element preview"
    >
      <rect x={0} y={140} width={320} height={20} fill={PALETTE.green} />
      <line x1={0} y1={80} x2={320} y2={80} stroke={PALETTE.gray} strokeWidth={2} />
      <circle cx={110} cy={95} r={14} fill={PALETTE.purple} />
      <circle cx={200} cy={60} r={9} fill={PALETTE.amber} />
      <rect x={250} y={104} width={26} height={26} fill="none" stroke={PALETTE.blue} strokeWidth={2} />
      {/* A sprite: 8x8 inline pixel art, drawn at 24 units and unsmoothed. */}
      <image
        href={COIN_SPRITE}
        x={196}
        y={40}
        width={24}
        height={24}
        style={{ imageRendering: "pixelated" }}
      />
      {/* A polygon: the op that draws a shape which rotates. */}
      <polygon
        points="60,52 41,59 46,52 41,45"
        fill="none"
        stroke={PALETTE.green}
        strokeWidth={2}
        strokeLinejoin="round"
      />
      <text
        x={10}
        y={12}
        fill={PALETTE.teal}
        fontSize={14}
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        dominantBaseline="hanging"
      >
        score 1200
      </text>

      {/* Controls, drawn over the ops as the component draws them. Static
          here: nothing consumes their input outside a live session. */}
      <g opacity={0.85}>
        <circle cx={44} cy={116} r={26} fill="none" stroke={PALETTE.teal} strokeWidth={1.5} opacity={0.5} />
        <circle cx={44} cy={116} r={11} fill={PALETTE.teal} opacity={0.85} />
      </g>
      <g opacity={0.8}>
        <circle cx={280} cy={116} r={22} fill={PALETTE.amber} fillOpacity={0.45} stroke={PALETTE.amber} strokeWidth={1.5} />
        <text
          x={280}
          y={116}
          fill="#FFFFFF"
          fontSize={17}
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          textAnchor="middle"
          dominantBaseline="central"
        >
          fire
        </text>
      </g>
    </svg>
  );
}

export default function ElementPreview({
  type,
  props = {},
}: {
  type: ElementType;
  props?: Record<string, unknown>;
}) {
  function renderElement() {
    switch (type) {
      case "badge":
        return (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <BadgePreview label="New" />
            <BadgePreview label="Live" color="green" />
            <BadgePreview label="ERC-20" variant="outline" color="blue" />
          </div>
        );
      case "button":
        return (
          <div style={{ display: "flex", gap: 8 }}>
            <ButtonPreview label="Submit" variant="primary" />
            <ButtonPreview label="Open" variant="secondary" />
          </div>
        );
      case "canvas":
        return <CanvasPreview />;
      case "icon":
        return <IconPreview />;
      case "image":
        return <ImagePreview aspect={props.aspect as string} />;
      case "item":
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <ItemPreview
              title="Engagement Score"
              description="Based on 24h activity"
              media={<TrendingMedia />}
            >
              <BadgePreview label="92" color="green" />
            </ItemPreview>
            <ItemPreview title="Share this Snap" description="Pre-fill the composer">
              <ButtonPreview label="Share" variant="secondary" icon="share" />
            </ItemPreview>
          </div>
        );
      case "item_group":
        return <ItemGroupPreview />;
      case "paginator":
        return <PaginatorPreview />;
      case "progress":
        return <ProgressPreview value={65} max={100} label="Upload progress" />;
      case "separator":
        return (
          <div>
            <div style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 6 }}>
              Section A
            </div>
            <SeparatorPreview />
            <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 6 }}>
              Section B
            </div>
          </div>
        );
      case "stack":
        return <StackPreview />;
      case "text":
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <TextPreview content="Welcome to Snaps" weight="bold" />
            <TextPreview content="Last updated 2 hours ago" size="sm" />
          </div>
        );
      case "input":
        return <InputPreview label="Email" placeholder="you@example.com" />;
      case "slider":
        return (
          <SliderPreview label="Rating (1-10)" min={1} max={10} defaultValue={7} />
        );
      case "switch":
        return <SwitchPreview label="Enable notifications" />;
      case "toggle_group":
        return <ToggleGroupPreview options={["Free", "Pro", "Team"]} />;
      default:
        return null;
    }
  }

  return <Card>{renderElement()}</Card>;
}

// Also export sub-components for flexible composition
export {
  BadgePreview,
  ButtonPreview,
  TextPreview,
  InputPreview,
  SliderPreview,
  SwitchPreview,
  ToggleGroupPreview,
  ProgressPreview,
  SeparatorPreview,
  IconPreview,
  ImagePreview,
  ItemPreview,
  ItemGroupPreview,
  StackPreview,
  Card,
};
