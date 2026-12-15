import { beforeAll, describe, expect, it } from "vitest";
import { testDb, denied } from "./helpers";

let t: Awaited<ReturnType<typeof testDb>>;
let team: typeof import("@/server/team");
let core: typeof import("@/server/core");
let storage: typeof import("@/lib/storage");
let owner: string, partner: string, helper: string;

beforeAll(async () => {
  t = await testDb("team");
  team = await import("@/server/team"); core = await import("@/server/core"); storage = await import("@/lib/storage");
  owner = await t.makeUser("owner"); partner = await t.makeUser("partner", { fin: true });
  await t.asUser(owner, async (tx) => {
    const items = await core.createItems(tx, { count: 2, quickName: "tee" });
    await core.recordSale(tx, { itemId: items[0].id, grossCents: 1500, noOrder: true });
  });
});

describe("team and access", () => {
  it("owner adds an assistant who can read items but not sales", async () => {
    const email = await t.asUser(owner, (tx) => team.checkNewMember(tx, { email: " Helper@Example.test ", role: "inventory_assistant" }));
    expect(email).toBe("helper@example.test");
    helper = await team.authAdmin.createUser(email, "temporary-pass-1");
    const m = await t.asUser(owner, (tx) => team.addMember(tx, { userId: helper, email, name: "Helper", role: "inventory_assistant" }));
    expect(m).toMatchObject({ role: "inventory_assistant", can_view_financials: false, active: true, expires_on: null });
    expect(await team.authAdmin.verifyPassword(email, "temporary-pass-1")).toBe(true);
    expect(await team.authAdmin.verifyPassword(email, "wrong-password")).toBe(false);
    expect((await t.asUser(helper, (tx) => tx`select 1 from items`)).length).toBe(2);
    expect(await denied(t.asUser(helper, (tx) => tx`select * from sales`))).toBe(true);
    expect(await denied(t.asUser(helper, (tx) => tx`select * from item_costs`))).toBe(true);
    // the same email can't be added twice, and weak temporary passwords are refused
    await expect(t.asUser(owner, (tx) => team.checkNewMember(tx, { email: "helper@example.test", role: "photographer" }))).rejects.toThrow(/already on the team/);
    await expect(team.authAdmin.createUser("x@example.test", "short")).rejects.toThrow(/at least 10/);
  });
  it("toggling financial access flips what they can see", async () => {
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { canViewFinancials: true }));
    expect((await t.asUser(helper, (tx) => tx`select 1 from sales`)).length).toBe(1);
    expect(await denied(t.asUser(helper, (tx) => tx`update sales set gross_cents = 1`))).toBe(true); // looking, not changing
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { canViewFinancials: false }));
    expect(await denied(t.asUser(helper, (tx) => tx`select * from sales`))).toBe(true);
  });
  it("a deactivated user is denied everything, immediately, and can be turned back on", async () => {
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { active: false }));
    for (const table of ["items", "products", "locations", "orders", "settings", "sales", "channels", "photos", "tasks"])
      expect(await denied(t.asUser(helper, (tx) => tx`select * from ${tx(table)}`)), table).toBe(true);
    expect(await denied(t.asUser(helper, (tx) => tx`insert into products(name) values ('x') returning id`))).toBe(true);
    expect(await denied(t.asUser(helper, (tx) => tx`select * from lot_labels`))).toBe(true);
    // the one thing left is their own team row (the sign-in check reads it to see they are turned off): nobody else's
    expect((await t.asUser(helper, (tx) => tx`select user_id, active from profiles`))).toEqual([{ user_id: helper, active: false }]);
    expect(await denied(t.asUser(helper, (tx) => tx`update profiles set active = true where user_id = ${helper}`))).toBe(true);
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { active: true }));
    expect((await t.asUser(helper, (tx) => tx`select 1 from items`)).length).toBe(2);
  });
  it("a partner cannot add people or change roles, access or passwords", async () => {
    expect((await t.asUser(partner, (tx) => team.listTeam(tx))).length).toBe(3); // partners can see the team
    await expect(t.asUser(partner, (tx) => team.updateMember(tx, helper, { role: "partner" }))).rejects.toThrow(/Only the owner/);
    await expect(t.asUser(partner, (tx) => team.updateMember(tx, partner, { role: "owner" }))).rejects.toThrow(/Only the owner/);
    await expect(t.asUser(partner, (tx) => team.checkNewMember(tx, { email: "friend@example.test", role: "partner" }))).rejects.toThrow(/Only the owner/);
    await expect(t.asUser(partner, (tx) => team.logPasswordReset(tx, helper))).rejects.toThrow();
    // straight at the database too, bypassing the app's own checks
    expect(await denied(t.asUser(partner, (tx) => tx`update profiles set role = 'owner' where user_id = ${partner}`))).toBe(true);
    expect(await denied(t.asUser(partner, (tx) => tx`insert into profiles(user_id, role) values (gen_random_uuid(), 'owner') returning user_id`))).toBe(true);
    expect((await t.asUser(owner, (tx) => team.listTeam(tx))).find((m) => m.user_id === helper)?.role).toBe("inventory_assistant");
    // and people who aren't admins don't see the team at all
    expect((await t.asUser(helper, (tx) => team.listTeam(tx))).map((m) => m.user_id)).toEqual([helper]);
  });
  it("the last owner cannot be demoted, deactivated or deleted", async () => {
    await expect(t.asUser(owner, (tx) => team.updateMember(tx, owner, { role: "partner" }))).rejects.toThrow(/only owner/);
    await expect(t.asUser(owner, (tx) => team.updateMember(tx, owner, { active: false }))).rejects.toThrow(/only owner/);
    // the database itself refuses, even for a privileged connection
    await expect(t.asService((tx) => tx`update profiles set active = false where user_id = ${owner}`)).rejects.toThrow(/only owner/);
    await expect(t.asService((tx) => tx`delete from profiles where user_id = ${owner}`)).rejects.toThrow(/only owner/);
    // with a second owner in place, the first can step down
    await t.asUser(owner, (tx) => team.updateMember(tx, partner, { role: "owner" }));
    expect((await t.asUser(owner, (tx) => team.updateMember(tx, owner, { role: "partner" }))).role).toBe("partner");
    await expect(t.asUser(partner, (tx) => team.updateMember(tx, partner, { active: false }))).rejects.toThrow(/only owner/);
    await t.asUser(partner, (tx) => team.updateMember(tx, owner, { role: "owner" }));
    await t.asUser(owner, (tx) => team.updateMember(tx, partner, { role: "partner", canViewFinancials: true }));
  });
  it("a temporary assistant is turned off after the end date by deactivateExpired", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    const mk = async (email: string, expiresOn: string | null) => {
      const id = await team.authAdmin.createUser(email, "temporary-pass-2");
      await t.asUser(owner, (tx) => team.addMember(tx, { userId: id, email, role: "inventory_assistant", expiresOn }));
      return id;
    };
    const past = await mk("temp-past@example.test", day(-2)), future = await mk("temp-future@example.test", day(5)), open = await mk("temp-open@example.test", null);
    expect(await denied(t.asUser(past, (tx) => tx`select 1 from items`))).toBe(true); // the database stops them the moment the date passes
    expect((await t.asUser(future, (tx) => tx`select 1 from items`)).length).toBe(2);
    const off = await t.asService((tx) => team.deactivateExpired(tx));               // the way the daily job runs it
    expect(off.map((o) => o.user_id)).toEqual([past]);
    expect(await denied(t.asUser(past, (tx) => tx`select * from items`))).toBe(true);
    expect((await t.asUser(future, (tx) => tx`select 1 from items`)).length).toBe(2);
    expect((await t.asUser(open, (tx) => tx`select 1 from items`)).length).toBe(2);
    expect(await t.asService((tx) => team.deactivateExpired(tx))).toEqual([]);       // safe to run again
    // turning them back on clears the old date so they aren't switched off again tomorrow
    const back = await t.asUser(owner, (tx) => team.updateMember(tx, past, { active: true }));
    expect(back).toMatchObject({ active: true, expires_on: null });
    await expect(t.asUser(owner, (tx) => team.addMember(tx, { userId: open, email: "o@example.test", role: "owner", expiresOn: day(3) }))).rejects.toThrow(/end date/);
  });
  it("owner resets a password; people change their own only with the current one", async () => {
    await team.authAdmin.setPassword(helper, "brand-new-pass-3");
    await t.asUser(owner, (tx) => team.logPasswordReset(tx, helper));
    expect(await team.authAdmin.verifyPassword("helper@example.test", "brand-new-pass-3")).toBe(true);
    expect(await team.authAdmin.verifyPassword("helper@example.test", "temporary-pass-1")).toBe(false);
    await expect(team.changeOwnPassword({ userId: helper, email: "helper@example.test", current: "not-my-password", next: "another-pass-44" })).rejects.toThrow(/current password/);
    await expect(team.changeOwnPassword({ userId: helper, email: "helper@example.test", current: "brand-new-pass-3", next: "short" })).rejects.toThrow(/at least 10/);
    await team.changeOwnPassword({ userId: helper, email: "helper@example.test", current: "brand-new-pass-3", next: "another-pass-44" });
    expect(await team.authAdmin.verifyPassword("helper@example.test", "another-pass-44")).toBe(true);
  });
  it("turning a person off also blocks their sign-in itself, and turning them back on restores it", async () => {
    // before: the helper can sign in (right password, not blocked)
    expect(await team.authAdmin.verifyPassword("helper@example.test", "another-pass-44")).toBe(true);
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { active: false }));
    const off = await team.syncSignInBlocks();
    expect(off.blocked).toContain(helper); expect(off.failed).toEqual([]);
    // the right password no longer gets them in at all, and the team row remembers the block
    expect(await team.authAdmin.verifyPassword("helper@example.test", "another-pass-44")).toBe(false);
    expect((await t.asService((tx) => tx`select banned_until > now() + interval '50 years' as banned from auth.users where id = ${helper}`))[0].banned).toBe(true);
    expect((await t.asService((tx) => tx`select signin_blocked_at is not null as blocked from profiles where user_id = ${helper}`))[0].blocked).toBe(true);
    // the sign-in still exists with the same id, so past records and the change history still name them
    expect((await t.asService((tx) => tx`select count(*)::int as n from auth.users where id = ${helper}`))[0].n).toBe(1);
    expect((await team.syncSignInBlocks()).blocked).not.toContain(helper); // nothing left to do: safe to run again
    // people who are on are never blocked
    expect((await t.asService((tx) => tx`select count(*)::int as n from auth.users u join profiles p on p.user_id = u.id where p.active and u.banned_until is not null`))[0].n).toBe(0);
    // back on: the block is lifted
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { active: true }));
    const on = await team.syncSignInBlocks();
    expect(on.unblocked).toContain(helper);
    expect(await team.authAdmin.verifyPassword("helper@example.test", "another-pass-44")).toBe(true);
    expect((await t.asService((tx) => tx`select signin_blocked_at from profiles where user_id = ${helper}`))[0].signin_blocked_at).toBeNull();
    // an end date that passed does the same through the daily job's two calls
    const id = await team.authAdmin.createUser("temp-block@example.test", "temporary-pass-9");
    await t.asUser(owner, (tx) => team.addMember(tx, { userId: id, email: "temp-block@example.test", role: "inventory_assistant", expiresOn: new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10) }));
    await t.asService((tx) => team.deactivateExpired(tx));
    expect((await team.syncSignInBlocks()).blocked).toContain(id);
    expect(await team.authAdmin.verifyPassword("temp-block@example.test", "temporary-pass-9")).toBe(false);
    // the last owner is still protected: they cannot be turned off, so they can never be blocked
    await expect(t.asUser(owner, (tx) => team.updateMember(tx, owner, { active: false }))).rejects.toThrow(/only owner/);
    expect((await t.asService((tx) => tx`select banned_until from auth.users where id = ${owner}`))[0].banned_until).toBeNull();
  });
  it("a failure to reach the sign-in system is reported and retried on the next call, never thrown", async () => {
    const real = team.authAdmin.setBlocked;
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { active: false }));
    team.authAdmin.setBlocked = async () => { throw new Error("sign-in service unreachable"); };
    try {
      const r = await team.syncSignInBlocks();
      expect(r.failed).toEqual([{ user_id: helper, error: "sign-in service unreachable" }]);
      // their data access is off regardless
      expect(await denied(t.asUser(helper, (tx) => tx`select * from items`))).toBe(true);
    } finally { team.authAdmin.setBlocked = real; }
    expect((await team.syncSignInBlocks()).blocked).toEqual([helper]); // retried and done
    await t.asUser(owner, (tx) => team.updateMember(tx, helper, { active: true }));
    expect((await team.syncSignInBlocks()).unblocked).toEqual([helper]);
  });
  it("keeps a readable history of access changes", async () => {
    const log = await t.asUser(owner, (tx) => team.accessLog(tx, 200));
    const about = (name: string) => log.filter((l) => l.about === name).map((l) => l.what);
    expect(about("Helper")).toEqual(expect.arrayContaining(["Sign-in blocked", "Sign-in unblocked"]));
    expect(about("Helper")).toEqual(expect.arrayContaining(["Password was reset by the owner", "Access turned off", "Access turned back on", "Financial access turned on", "Financial access turned off", "Added to the team as Inventory assistant"]));
    expect(log.find((l) => l.what === "Access turned off" && l.about === "Helper")?.who).toBe("owner");
    expect(log.some((l) => l.who?.startsWith("Automatic") && l.what.startsWith("Access turned off"))).toBe(true); // the end-date job
    expect(await denied(t.asUser(helper, (tx) => team.accessLog(tx)))).toBe(true);    // no financial access, no history
  });
});

describe("settings and system check", () => {
  it("only owner and partner change settings; other fields under the same key are kept", async () => {
    await t.asUser(partner, (tx) => team.saveBusiness(tx, { name: "Kait's Closet" }));
    await t.asUser(owner, (tx) => team.saveAccountingReview(tx, { reviewed: true, reviewedOn: "2026-12-01" }));
    const s = await t.asUser(helper, (tx) => team.getStudioSettings(tx));
    expect(s.business).toEqual({ name: "Kait's Closet", owner_name: "Kaitlyn", timezone: "America/Chicago" }); // the time zone is now part of the business settings
    expect(s.accounting).toEqual({ method: "specific_identification", reviewed_with_accountant: true, reviewed_on: "2026-12-01" });
    await expect(t.asUser(helper, (tx) => team.saveBusiness(tx, { name: "Mine now" }))).rejects.toThrow();
    await expect(t.asUser(owner, (tx) => team.saveBusiness(tx, { name: "  " }))).rejects.toThrow(/business name/);
    await t.asUser(owner, (tx) => team.saveAccountingReview(tx, { reviewed: false }));
    expect((await t.asUser(owner, (tx) => team.getStudioSettings(tx))).accounting).toMatchObject({ reviewed_with_accountant: false, reviewed_on: null });
  });
  it("system check really writes and reads storage, and never returns secret values", async () => {
    process.env.CRON_SECRET_PROBE = "x";
    const checks = await t.asUser(owner, (tx) => team.systemCheck(tx, { storage: { put: storage.putFile, get: storage.getFile }, aiConfigured: false }));
    const by = Object.fromEntries(checks.map((c) => [c.key, c]));
    expect(by.db.state).toBe("ok"); expect(by.storage.state).toBe("ok"); expect(by.auth.state).toBe("off"); expect(by.ai.state).toBe("off");
    const broken = await team.storageRoundTrip({ put: async () => { throw new Error("bucket not found"); }, get: storage.getFile });
    expect(broken).toMatchObject({ ok: false }); expect(broken.detail).toMatch(/bucket not found/);
    const text = JSON.stringify(checks);
    for (const secret of [process.env.DATABASE_URL!, process.env.AUTH_SECRET ?? "\u0000none"]) expect(text).not.toContain(secret);
  });
});
