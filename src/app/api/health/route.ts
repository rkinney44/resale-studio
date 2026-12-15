// For uptime checks. Says the app is answering and nothing else: no versions, no configuration, no data.
export const dynamic = "force-dynamic";
export function GET() {
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
