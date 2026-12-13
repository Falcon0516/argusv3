import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "ARGUS · Agents — Arena, Pool & Live Workflow",
  description: "Live view of every ARGUS agent, the model pool and the frame-flow pipeline.",
};

export default function AgentsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
