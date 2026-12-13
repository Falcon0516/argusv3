import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  // Class names fixed by CONTRACT §4.3 are built dynamically by other agents,
  // so make sure they are always emitted.
  safelist: [
    "argus-anim-float",
    "argus-anim-bubble-pop",
    "argus-anim-thinking-dots",
    "argus-anim-spawn",
    "argus-anim-evict",
    "argus-anim-load-scan",
    "argus-anim-slot-glow",
    "argus-anim-alert-shake",
    "argus-anim-flow-dash",
    "argus-anim-pulse-packet",
    "argus-anim-stamp-in",
    "argus-panel",
    "argus-grid-bg",
    "argus-scroll",
    "argus-glow-cyan",
    "argus-glow-violet",
    "argus-glow-amber",
    "argus-glow-red",
    "argus-glow-green",
  ],
  theme: {
    extend: {
      colors: {
        argus: {
          bg: "#0B1020",
          panel: "#111A2E",
          panel2: "#0F1729",
          line: "#1E2B47",
          text: "#E6F1FF",
          muted: "#8AA0C0",
          cyan: "#22D3EE",
          violet: "#8B5CF6",
          amber: "#F59E0B",
          red: "#EF4444",
          green: "#22C55E",
        },
      },
      keyframes: {
        critFlash: {
          "0%, 100%": {
            boxShadow: "0 0 0 2px rgba(239, 68, 68, 0.95), 0 0 24px rgba(239, 68, 68, 0.55)",
          },
          "50%": {
            boxShadow: "0 0 0 1px rgba(239, 68, 68, 0.25), 0 0 6px rgba(239, 68, 68, 0.15)",
          },
        },
      },
      animation: {
        "crit-flash": "critFlash 1.1s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};

export default config;
