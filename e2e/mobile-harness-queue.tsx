// Harness page for e2e/mobile-queue.mjs: the app's real waiting-work queue, upload client, PendingWork chip, PhotoView and
// update banner. Only the server actions are stand-ins (mobile-harness-stubs.ts).
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PendingWork, usePendingWork } from "@/components/offline/pending-work";
import { PhotoView } from "@/components/offline/photo-view";
import { SwRegister } from "@/components/sw-register";
import { enqueueAction, enqueuePhoto, getQueue, queueIsDurable } from "@/lib/offline";
import { sendDirect, type UploadProgress } from "@/lib/upload-client";

type W = Window & { __progress: UploadProgress[]; __direct: (bytes: number) => Promise<string>; __queue: () => unknown; __durable: () => boolean; __enqueueScan: () => Promise<unknown> };
const w = window as unknown as W;
w.__progress = [];
w.__queue = () => getQueue().snapshot();
w.__durable = () => queueIsDurable();
w.__direct = async (bytes) => sendDirect(new File([new Uint8Array(bytes).fill(9)], "big.bin", { type: "application/octet-stream" }), { onProgress: (p) => w.__progress.push(p), retryDelayMs: 50 });
w.__enqueueScan = () => enqueueAction("assign_bin", { itemCode: "ITM-000007", binCode: "A-01-02" }, "ITM-000007 to A-01-02");

function App() {
  const s = usePendingWork();
  const [msg, setMsg] = useState("");
  const params = new URLSearchParams(location.search);
  return (
    <div>
      <h1>Queue harness</h1>
      <label>Take photo <input data-testid="file" type="file" multiple onChange={async (e) => {
        const files = [...(e.target.files ?? [])];
        const stamp = ` [${Date.now()}]`; // so a test can tell one result from the one before
        try { for (const f of files) await enqueuePhoto({ file: f, itemCode: params.get("item") ?? "ITM-000123", shot: "front", shotLabel: "Front" }); setMsg(`kept ${files.length}${stamp}`); }
        catch (err) { setMsg(`not kept: ${err instanceof Error ? err.message : err}${stamp}`); }
        e.target.value = "";
      }} /></label>
      <p data-testid="msg">{msg}</p>
      <p data-testid="counts">{s.ready ? `waiting=${s.waiting} failed=${s.failed} paused=${s.paused ?? "no"} working=${s.working ? "yes" : "no"}` : "loading"}</p>
      <PendingWork />
      <div style={{ width: 160, height: 160 }}><PhotoView src="/harness/broken.heic" needsDisplayCopy alt="Front of test item" /></div>
      <div style={{ width: 160, height: 160 }}><PhotoView src="/harness/original.heic" displaySrc="/harness/ok.jpg" alt="Back of test item" /></div>
      <SwRegister />
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
