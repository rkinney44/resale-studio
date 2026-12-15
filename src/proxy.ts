import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { env, isPublicPath } from "@/lib/env";

// Runs before every request. Keeps the sign-in session fresh and sends signed-out visitors to /login.
// The real authorization happens again inside every page and in the database (row level security).
//
// Session refresh follows Supabase's current Next.js guidance
// (https://supabase.com/docs/guides/auth/server-side/creating-a-client, read 2026-12-15):
//   - a new client per request, with getAll/setAll cookie handling;
//   - refreshed cookies are written to both the forwarded request and the response, together with the cache headers
//     the library passes (so a response that carries a session cookie is never cached by a CDN);
//   - getClaims() verifies the token (and refreshes an expiring session first). getSession() is never trusted here.
// The list of addresses a signed-out visitor may reach lives in src/lib/env.ts (isPublicPath).
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  let response = NextResponse.next({ request });
  let signedIn = false;

  if (env.authMode === "local") {
    signedIn = request.cookies.has("rs_session");
  } else {
    const supabase = createServerClient(env.supabaseUrl, env.supabasePublishableKey, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (list, headers) => {
          list.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
          Object.entries(headers ?? {}).forEach(([key, value]) => response.headers.set(key, value));
        },
      },
    });
    // Do not put any code between creating the client and this call: it is what refreshes the session.
    const { data } = await supabase.auth.getClaims();
    signedIn = !!data?.claims?.sub;
  }

  if (!signedIn && !isPublicPath(pathname)) {
    // API callers get a plain 401 instead of a redirect to an HTML page
    if (pathname.startsWith("/api/")) return new NextResponse("Not signed in", { status: 401, headers: { "Cache-Control": "no-store" } });
    const url = request.nextUrl.clone();
    url.pathname = "/login"; url.search = "";
    const redirect = NextResponse.redirect(url);
    // keep any refreshed or cleared session cookies
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    return redirect;
  }
  return response;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|icon|apple-icon|manifest.webmanifest|sw.js).*)"] };
