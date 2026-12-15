// Every address in the navigation is a real page, and the sign-in landing rules point at real pages too.
import { describe, expect, it } from "vitest";
import { existsSync } from "fs";
import path from "path";
import { LANDING, MODES, MORE, landingFor } from "@/lib/nav";

const APP = path.resolve(__dirname, "../src/app/(app)");
const isPage = (href: string) => existsSync(path.join(APP, href.split("?")[0].split("#")[0], "page.tsx"));

describe("navigation", () => {
  it("every More and mode link is a real page", () => {
    for (const n of [...MORE, ...MODES]) expect(isPage(n.href), n.href).toBe(true);
  });
  it("has the wave 2 screens with the right access", () => {
    const by = (h: string) => MORE.find((n) => n.href === h);
    expect(by("/stock")).toMatchObject({ label: "What's Available" });
    expect(by("/ai")).toMatchObject({ label: "AI Help", admin: true });
    expect(by("/money/exceptions")).toMatchObject({ label: "Needs Review", fin: true });
    expect(by("/listings/tasks")).toMatchObject({ label: "Listings to Update" });
    expect(by("/settings")?.admin).toBeFalsy();
  });
  it("sends each helper to the screen for their job after sign-in", () => {
    expect(landingFor("inventory_assistant")).toBe("/recovery");
    expect(landingFor("fulfillment_assistant")).toBe("/orders");
    expect(landingFor("photographer")).toBe("/photo");
    expect(landingFor("accountant")).toBe("/money");
    expect(landingFor("owner")).toBe("/");
    expect(landingFor("partner")).toBe("/");
    expect(landingFor(null)).toBe("/");
    for (const href of Object.values(LANDING)) expect(isPage(href!), href).toBe(true);
  });
});
