import { Suspense } from "react";
import { LanShareApp } from "@/components/LanShareApp";

export default function Home() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-slate-950 text-sm text-slate-400">
          Initializing LanPulse P2P workspace...
        </div>
      }
    >
      <LanShareApp />
    </Suspense>
  );
}
