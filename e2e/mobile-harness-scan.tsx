// Harness page for e2e/mobile-scan.mjs: the app's real <Scanner>, with every read collected on window.
import { createRoot } from "react-dom/client";
import { Scanner, scanFeedback } from "@/components/scanner";

type W = Window & { __scans: string[]; __tone: (t: "success" | "error") => boolean };
const w = window as unknown as W;
w.__scans = [];
w.__tone = (t) => scanFeedback(t);
const params = new URLSearchParams(location.search);

createRoot(document.getElementById("root")!).render(
  <div>
    <h1>Scanner harness</h1>
    <Scanner autoStartCamera={params.get("auto") === "1"} sound={params.get("sound") === "manual" ? "manual" : "auto"} onScan={(code) => { w.__scans.push(code); document.getElementById("out")!.textContent = w.__scans.join("\n"); return code.startsWith("BAD") ? false : undefined; }} />
    <button type="button" id="elsewhere">Something else on the page</button>
    <pre id="out" data-testid="scans" />
  </div>,
);
