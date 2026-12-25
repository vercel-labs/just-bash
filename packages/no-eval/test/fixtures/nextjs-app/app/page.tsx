import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

export default function HomePage(): ReactNode {
  const stackLine = new Error("ssr-probe").stack?.split("\n")[0] ?? "no-stack";
  return (
    <main>
      <h1>no-eval Next.js SSR OK</h1>
      <p data-testid="ssr-stack">{stackLine}</p>
    </main>
  );
}
