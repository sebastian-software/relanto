/* cspell:ignore dmarc dkim domainkey selectorless idna bcher */
import { generateKeyPairSync } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyDkimRecords } from "./dashboard-sender-dns-dkim.ts";
import { classifyDmarcRecords } from "./dashboard-sender-dns-dmarc.ts";
import {
  composeDkimName,
  composeQueryName,
  parseDkimSelector,
  parseSenderDomain,
} from "./dashboard-sender-dns-names.ts";
import { classifySpfRecords } from "./dashboard-sender-dns-spf.ts";
import {
  createSenderDnsResolver,
  getDashboardSenderDnsSettings,
  runDashboardSenderDnsCheck,
  updateDashboardSenderDnsSelector,
} from "./dashboard-sender-dns.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  lockSmtpConfig,
  upsertSmtpConfig,
} from "./service.ts";

const actor = "system-admin-1";
const auditAction = "smtp_config.dkim_selector_updated";
const completedAt = new Date("2026-12-14T10:11:12.345Z");

const smtp = {
  defaultFromAddress: "Sender@Example.COM",
  host: "smtp.example.com",
  name: "SMTP",
  password: "example-secret",
  port: 587,
  username: "mailer",
};

let counter = 0;

function seedProfile({ from, selector } = {}) {
  counter += 1;
  const admin = createApplicationAdmin(actor, "systemAdmin", { label: `Owner ${counter}` });
  const application = createApplication(actor, "systemAdmin", {
    applicationAdminId: admin.id,
    label: `Application ${counter}`,
  });
  const config = upsertSmtpConfig(actor, "systemAdmin", {
    ...smtp,
    applicationId: application.id,
  });
  if (from !== undefined) {
    getDatabase()
      .prepare("UPDATE smtp_configs SET default_from_address = ? WHERE id = ?")
      .run(from, config.id);
  }
  if (selector !== undefined) {
    getDatabase()
      .prepare("UPDATE smtp_configs SET dkim_selector = ? WHERE id = ?")
      .run(selector, config.id);
  }
  return { applicationId: application.id, configId: config.id };
}

function auditEntries() {
  return getDatabase()
    .prepare("SELECT * FROM audit_logs WHERE action = ? ORDER BY created_at, id")
    .all(auditAction);
}

function storedSelector(configId) {
  return getDatabase().prepare("SELECT dkim_selector FROM smtp_configs WHERE id = ?").get(configId)
    .dkim_selector;
}

function dnsError(code) {
  return Object.assign(new Error(`query ${code}`), { code });
}

const hang = Symbol("hang");

// A request-local resolver fake. `answers` maps an absolute query name to TXT
// character-string arrays, an error code string, or `hang`. Unlisted names are NXDOMAIN.
function fakeResolver(answers = {}) {
  const queries = [];
  const cancel = vi.fn();
  const resolver = {
    cancel,
    async resolveTxt(name) {
      queries.push(name);
      const answer = answers[name];
      if (answer === undefined) {
        throw dnsError("ENOTFOUND");
      }
      if (answer === hang) {
        return new Promise(() => {});
      }
      if (typeof answer === "string") {
        throw dnsError(answer);
      }
      return answer;
    },
  };
  const createResolver = vi.fn(() => resolver);
  return { cancel, createResolver, queries, resolver };
}

function runCheck(ids, fake) {
  return runDashboardSenderDnsCheck(ids, {
    createResolver: fake.createResolver,
    now: () => completedAt,
  });
}

function rsaKey(bits, type = "spki") {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  return publicKey.export({ format: "der", type }).toString("base64");
}

function ed25519Key() {
  const { publicKey } = generateKeyPairSync("ed25519");
  return publicKey.export({ format: "der", type: "spki" }).subarray(-32);
}

describe("sender DNS persistence", () => {
  let directory;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "relanto-sender-dns-"));
    vi.stubEnv("MAILER_DB_PATH", join(directory, "mailer.sqlite"));
    vi.stubEnv("MAILER_SECRET_KEY", "test-mailer-secret-with-at-least-32-chars");
    resetDatabase();
  });

  afterEach(() => {
    resetDatabase();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(directory, { force: true, recursive: true });
  });

  describe("settings and selector updates", () => {
    it("reads a fresh profile with an unset selector and the normalized domain", () => {
      const { applicationId, configId } = seedProfile();

      expect(getDashboardSenderDnsSettings(applicationId)).toEqual({
        applicationId,
        configId,
        domain: "example.com",
        domainError: null,
        locked: false,
        selector: null,
      });
      expect(getDashboardSenderDnsSettings("missing-application")).toBeNull();
    });

    it("saves a normalized selector, audits it and survives reload and unrelated SMTP updates", () => {
      const { applicationId, configId } = seedProfile();

      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId,
          configId,
          selector: "  SeLector1 ",
        }),
      ).toEqual({ selector: "selector1", status: "saved" });
      expect(storedSelector(configId)).toBe("selector1");

      resetDatabase();
      expect(getDashboardSenderDnsSettings(applicationId).selector).toBe("selector1");

      upsertSmtpConfig(
        actor,
        "systemAdmin",
        { ...smtp, applicationId, host: "smtp2.example.com", password: undefined },
        configId,
      );
      expect(getDashboardSenderDnsSettings(applicationId).selector).toBe("selector1");

      const entries = auditEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        actor_id: actor,
        actor_type: "systemAdmin",
        entity_id: configId,
        entity_type: "smtp_config",
      });
      expect(JSON.parse(entries[0].details_json)).toEqual({ applicationId, selector: "selector1" });
    });

    it("accepts selectors with several DNS labels and underscores", () => {
      const { applicationId, configId } = seedProfile();

      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId,
          configId,
          selector: "s1.Provider_x",
        }),
      ).toEqual({ selector: "s1.provider_x", status: "saved" });
    });

    it("clears the selector with a blank value, audits it and restores the unset state", () => {
      const { applicationId, configId } = seedProfile({ selector: "sel1" });

      expect(
        updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "  " }),
      ).toEqual({
        status: "cleared",
      });
      expect(storedSelector(configId)).toBeNull();
      expect(getDashboardSenderDnsSettings(applicationId).selector).toBeNull();
      const entries = auditEntries();
      expect(entries).toHaveLength(1);
      expect(JSON.parse(entries[0].details_json)).toEqual({ applicationId, selector: null });
    });

    it.each(["bad selector", "a..b", "-lead", "trail-", "sel@x", "sel/x", "a".repeat(64), "sél!"])(
      "rejects the malformed selector %j without writing or auditing",
      (selector) => {
        const { applicationId, configId } = seedProfile({ selector: "keep" });

        expect(
          updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector }),
        ).toEqual({
          reason: "selector_invalid",
          status: "invalid_selector",
        });
        expect(storedSelector(configId)).toBe("keep");
        expect(auditEntries()).toHaveLength(0);
      },
    );

    it("rejects a selector that makes the composed DKIM name too long", () => {
      const label = "a".repeat(60);
      const { applicationId, configId } = seedProfile({
        from: `x@${label}.${label}.${label}.${label}.com`,
      });

      expect(
        updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "sel" }),
      ).toEqual({ reason: "name_too_long", status: "invalid_selector" });
      expect(
        updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "" }),
      ).toEqual({
        status: "cleared",
      });
      expect(auditEntries()).toHaveLength(1);
    });

    it("rejects an overlong selector", () => {
      const { applicationId, configId } = seedProfile();

      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId,
          configId,
          selector: `${"a".repeat(60)}.`.repeat(5),
        }),
      ).toEqual({ reason: "name_too_long", status: "invalid_selector" });
      expect(auditEntries()).toHaveLength(0);
    });

    it("keeps selectors isolated per configuration", () => {
      const first = seedProfile();
      const second = seedProfile();

      updateDashboardSenderDnsSelector(actor, { ...first, selector: "first" });

      expect(getDashboardSenderDnsSettings(first.applicationId).selector).toBe("first");
      expect(getDashboardSenderDnsSettings(second.applicationId).selector).toBeNull();
      updateDashboardSenderDnsSelector(actor, { ...second, selector: "second" });
      updateDashboardSenderDnsSelector(actor, { ...first, selector: "" });
      expect(getDashboardSenderDnsSettings(first.applicationId).selector).toBeNull();
      expect(getDashboardSenderDnsSettings(second.applicationId).selector).toBe("second");
    });

    it("rejects edits of a locked configuration but keeps it readable", () => {
      const { applicationId, configId } = seedProfile({ selector: "keep" });
      lockSmtpConfig(actor, "systemAdmin", configId);

      expect(
        updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "other" }),
      ).toEqual({ status: "locked" });
      expect(
        updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "" }),
      ).toEqual({
        status: "locked",
      });
      expect(storedSelector(configId)).toBe("keep");
      expect(auditEntries()).toHaveLength(0);
      expect(getDashboardSenderDnsSettings(applicationId)).toMatchObject({
        locked: true,
        selector: "keep",
      });
    });

    it("rejects updates for a missing application, a missing config and stale config IDs", () => {
      const withConfig = seedProfile();
      counter += 1;
      const admin = createApplicationAdmin(actor, "systemAdmin", { label: `Owner ${counter}` });
      const bare = createApplication(actor, "systemAdmin", {
        applicationAdminId: admin.id,
        label: `Bare ${counter}`,
      });

      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId: bare.id,
          configId: withConfig.configId,
          selector: "sel",
        }),
      ).toEqual({ status: "config_missing" });
      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId: "no-such-application",
          configId: withConfig.configId,
          selector: "sel",
        }),
      ).toEqual({ status: "config_missing" });
      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId: withConfig.applicationId,
          configId: "stale-config",
          selector: "sel",
        }),
      ).toEqual({ status: "config_stale" });

      const other = seedProfile();
      expect(
        updateDashboardSenderDnsSelector(actor, {
          applicationId: withConfig.applicationId,
          configId: other.configId,
          selector: "sel",
        }),
      ).toEqual({ status: "config_stale" });
      expect(storedSelector(withConfig.configId)).toBeNull();
      expect(storedSelector(other.configId)).toBeNull();
      expect(auditEntries()).toHaveLength(0);
    });

    it("treats a replaced configuration as stale and starts the new one unset", () => {
      const { applicationId, configId } = seedProfile({ selector: "old" });
      getDatabase().prepare("DELETE FROM smtp_configs WHERE id = ?").run(configId);
      const replacement = upsertSmtpConfig(actor, "systemAdmin", { ...smtp, applicationId });

      expect(
        updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "sel" }),
      ).toEqual({ status: "config_stale" });
      expect(getDashboardSenderDnsSettings(applicationId)).toMatchObject({
        configId: replacement.id,
        selector: null,
      });
      expect(auditEntries()).toHaveLength(0);
    });

    it("returns an unusable stored selector unchanged and treats a blank one as unset", () => {
      const bad = seedProfile({ selector: "bad selector" });
      const blank = seedProfile({ selector: "   " });

      expect(getDashboardSenderDnsSettings(bad.applicationId).selector).toBe("bad selector");
      expect(getDashboardSenderDnsSettings(blank.applicationId).selector).toBeNull();
    });
  });

  describe("name derivation", () => {
    it.each([
      ["Sender@Example.COM", "example.com"],
      ["  a@sub.Example.org  ", "sub.example.org"],
      ["user@Bücher.Example", "xn--bcher-kva.example"],
    ])("normalizes the domain of %j to %j", (address, domain) => {
      expect(parseSenderDomain(address)).toEqual({ domain, domainError: null });
    });

    it.each([
      ["user@[192.0.2.1]", "ip_literal"],
      ["user@[IPv6:2001:db8::1]", "ip_literal"],
      ["user@192.0.2.1", "ip_literal"],
      ["user@2001:db8::1", "domain_invalid"],
      ["user@localhost", "domain_invalid"],
      ["user@example.123", "domain_invalid"],
      ["user@exa mple.com", "domain_invalid"],
      ["user@-bad.example.com", "domain_invalid"],
      ["user@exa_mple.com", "domain_invalid"],
      ["user@example.com/path", "domain_invalid"],
      ["user@%65xample.com", "domain_invalid"],
      ["user@", "domain_invalid"],
      ["user@a..b.com", "domain_invalid"],
      [`user@${"a".repeat(64)}.example.com`, "domain_invalid"],
      [`user@${Array.from({ length: 5 }, () => "a".repeat(60)).join(".")}.com`, "domain_invalid"],
      ["no-at-sign.example.com", "address_invalid"],
      ["@example.com", "address_invalid"],
      ["a b@example.com", "address_invalid"],
      ["odd@name@example.com", "address_invalid"],
    ])("rejects the address %j with %s and no domain", (address, domainError) => {
      expect(parseSenderDomain(address)).toEqual({ domain: null, domainError });
    });

    it("composes absolute names and refuses names beyond the DNS limit", () => {
      expect(composeQueryName("_dmarc", "example.com")).toBe("_dmarc.example.com.");
      expect(composeDkimName("sel", "example.com")).toBe("sel._domainkey.example.com.");
      const long = Array.from({ length: 4 }, () => "a".repeat(60)).join(".") + ".com";
      expect(long).toHaveLength(247);
      expect(composeQueryName("_dmarc", long)).toBeNull();
      expect(composeDkimName("sel", long)).toBeNull();
      expect(composeQueryName("a".repeat(5), long)).not.toBeNull();
    });

    it("normalizes selectors through IDNA and rejects non-name input", () => {
      expect(parseDkimSelector(" Selector1 ")).toEqual({ ok: true, selector: "selector1" });
      expect(parseDkimSelector("s1.provider")).toEqual({ ok: true, selector: "s1.provider" });
      expect(parseDkimSelector("bücher")).toEqual({ ok: true, selector: "xn--bcher-kva" });
      expect(parseDkimSelector("a b")).toEqual({ ok: false, reason: "selector_invalid" });
      expect(parseDkimSelector("")).toEqual({ ok: false, reason: "selector_invalid" });
      expect(parseDkimSelector("x".repeat(254))).toEqual({ ok: false, reason: "name_too_long" });
    });

    it("rejects a selector that already contains the _domainkey label", () => {
      for (const value of ["s1._domainkey", "S1._DomainKey", "_domainkey", "a._DOMAINKEY.b"]) {
        expect(parseDkimSelector(value)).toEqual({
          ok: false,
          reason: "selector_contains_domainkey",
        });
      }
      expect(parseDkimSelector("s1._domainkeys")).toEqual({ ok: true, selector: "s1._domainkeys" });
      expect(parseDkimSelector("_s1")).toEqual({ ok: true, selector: "_s1" });
    });
  });

  describe("SPF classification", () => {
    it("treats no or unrelated TXT records as missing", () => {
      expect(classifySpfRecords([])).toEqual({ status: "missing" });
      expect(classifySpfRecords(["google-site-verification=abc", "v=spf10 -all"])).toEqual({
        status: "missing",
      });
    });

    it.each([
      "v=spf1 -all",
      "v=spf1",
      "V=SPF1 MX ~ALL",
      "v=spf1 a mx a:mail.example.com/24//64 mx:example.com ip4:192.0.2.0/24 ip6:2001:db8::/32 ptr include:_spf.example.com ~all",
      "v=spf1 exists:%{i}._spf.%{d} redirect=_spf.example.com",
      "v=spf1 -all exp=explain.example.com",
      "v=spf1 include:_spf.example.com ext-mod=anything-goes -all",
      "v=spf1 foo=bar -all",
      "v=spf1 x.y_z-1=%{l}.%{d}%% -all",
    ])("accepts the valid record %j", (record) => {
      expect(classifySpfRecords([record])).toEqual({ status: "valid" });
    });

    it.each([
      ["v=spf1 foo:bar -all", "unknown_mechanism"],
      ["v=spf1 ip5:192.0.2.1 -all", "unknown_mechanism"],
      ["v=spf1 ip4:300.1.1.1 -all", "invalid_mechanism"],
      ["v=spf1 ip4:192.0.2.0/33 -all", "invalid_mechanism"],
      ["v=spf1 ip6:2001:db8::/129 -all", "invalid_mechanism"],
      ["v=spf1 ip4 -all", "invalid_mechanism"],
      ["v=spf1 include -all", "invalid_mechanism"],
      ["v=spf1 include:nodot -all", "invalid_mechanism"],
      ["v=spf1 all:x", "invalid_mechanism"],
      ["v=spf1 a:%{z}.example.com", "invalid_mechanism"],
      ["v=spf1 a:%{d0}.example.com", "invalid_mechanism"],
      ["v=spf1 a:%x.example.com", "invalid_mechanism"],
      ["v=spf1 redirect=a.example.com redirect=b.example.com", "duplicate_modifier"],
      ["v=spf1 exp=a.example.com exp=b.example.com", "duplicate_modifier"],
      ["v=spf1 redirect=nodot", "invalid_modifier"],
      ["v=spf1 vendor=%{q} -all", "invalid_modifier"],
      ["v=spf1 -all é", "invalid_character"],
    ])("rejects %j as invalid (%s)", (record, reason) => {
      expect(classifySpfRecords([record])).toEqual({ reason, status: "invalid" });
    });

    it("ignores unrelated records beside one SPF record and rejects several candidates", () => {
      expect(classifySpfRecords(["other=1", "v=spf1 -all"])).toEqual({ status: "valid" });
      expect(classifySpfRecords(["v=spf1 -all", "v=spf1 ~all"])).toEqual({
        reason: "multiple_records",
        status: "invalid",
      });
      expect(classifySpfRecords(["v=spf1 -all", "v=spf1 -all"])).toEqual({
        reason: "multiple_records",
        status: "invalid",
      });
    });

    it("limits the DNS-querying terms of the record to ten", () => {
      const ten =
        "v=spf1 include:a.example.com a mx ptr exists:%{i}.example.com include:b.example.com" +
        " A:c.example.com MX:d.example.com ?include:e.example.com ip4:192.0.2.1 exp=x.example.com" +
        " redirect=f.example.com";
      expect(classifySpfRecords([ten])).toEqual({ status: "valid" });
      expect(classifySpfRecords([`${ten} ~include:g.example.com`])).toEqual({
        reason: "too_many_lookups",
        status: "invalid",
      });
      expect(classifySpfRecords([`v=spf1 ${"include:a.example.com ".repeat(11)}-all`])).toEqual({
        reason: "too_many_lookups",
        status: "invalid",
      });
    });

    it("does not count mechanisms after the first all", () => {
      const afterAll = `v=spf1 -all ${"a ".repeat(11)}`.trim();
      expect(classifySpfRecords([afterAll])).toEqual({ status: "valid" });
      const beforeAll = `v=spf1 ${"a ".repeat(11)}-all`;
      expect(classifySpfRecords([beforeAll])).toEqual({
        reason: "too_many_lookups",
        status: "invalid",
      });
    });

    it("does not count redirect when the record has an all mechanism", () => {
      const tenWithAll = `v=spf1 ${"include:a.example.com ".repeat(10)}-all redirect=b.example.com`;
      expect(classifySpfRecords([tenWithAll])).toEqual({ status: "valid" });
      const tenWithoutAll = `v=spf1 ${"include:a.example.com ".repeat(10)}redirect=b.example.com`;
      expect(classifySpfRecords([tenWithoutAll])).toEqual({
        reason: "too_many_lookups",
        status: "invalid",
      });
    });

    it("rejects an oversized record", () => {
      expect(classifySpfRecords([`v=spf1 ${"x=1 ".repeat(3000)}`])).toEqual({
        reason: "record_too_long",
        status: "invalid",
      });
    });
  });

  describe("DMARC classification", () => {
    it("treats no, unrelated and non-DMARC records as missing", () => {
      expect(classifyDmarcRecords([])).toEqual({ status: "missing" });
      expect(classifyDmarcRecords(["v=spf1 -all", "hello"])).toEqual({ status: "missing" });
    });

    it.each([
      ["v=DMARC1; p=reject; rua=mailto:dmarc@example.com", "reject"],
      ["v=DMARC1;p=quarantine", "quarantine"],
      ["V = DMARC1 ; P = NONE ;", "none"],
      ["v=DMARC1; p=none; foo=1; foo=2; adkim=s; aspf=r; fo=1", "none"],
    ])("accepts %j with policy %s", (record, policy) => {
      expect(classifyDmarcRecords([record])).toEqual({
        policy,
        policyFallback: null,
        subdomainPolicyInvalid: false,
        status: "valid",
      });
    });

    it("falls back to p=none when the policy is missing or invalid and a reporting URI qualifies", () => {
      expect(classifyDmarcRecords(["v=DMARC1; rua=mailto:a@example.com"])).toEqual({
        policy: "none",
        policyFallback: "policy_missing",
        subdomainPolicyInvalid: false,
        status: "valid",
      });
      expect(classifyDmarcRecords(["v=DMARC1; p=bogus; rua=mailto:a@example.com!10m,x"])).toEqual({
        policy: "none",
        policyFallback: "policy_invalid",
        subdomainPolicyInvalid: false,
        status: "valid",
      });
      expect(
        classifyDmarcRecords(["v=DMARC1; p=bogus; sp=bogus; rua=https://reports.example.com/d"]),
      ).toEqual({
        policy: "none",
        policyFallback: "policy_invalid",
        subdomainPolicyInvalid: true,
        status: "valid",
      });
    });

    it("keeps p and flags an invalid sp or np without falling back or rejecting", () => {
      for (const record of [
        "v=DMARC1; p=reject; sp=bogus; rua=https://reports.example.com/d",
        "v=DMARC1; p=reject; np=bogus",
        "v=DMARC1; p=reject; sp=none; NP=",
      ]) {
        expect(classifyDmarcRecords([record])).toEqual({
          policy: "reject",
          policyFallback: null,
          subdomainPolicyInvalid: true,
          status: "valid",
        });
      }
      expect(classifyDmarcRecords(["v=DMARC1; p=quarantine; sp=Reject; np=none"])).toEqual({
        policy: "quarantine",
        policyFallback: null,
        subdomainPolicyInvalid: false,
        status: "valid",
      });
    });

    it("rejects a missing or invalid policy without a qualifying reporting URI", () => {
      expect(classifyDmarcRecords(["v=DMARC1"])).toEqual({
        reason: "policy_missing",
        status: "invalid",
      });
      expect(classifyDmarcRecords(["v=DMARC1; p=bogus"])).toEqual({
        reason: "policy_invalid",
        status: "invalid",
      });
      expect(classifyDmarcRecords(["v=DMARC1; p=bogus; rua=notauri"])).toEqual({
        reason: "policy_invalid",
        status: "invalid",
      });
      expect(classifyDmarcRecords(["v=DMARC1; p=bogus; np=bogus"])).toEqual({
        reason: "policy_invalid",
        status: "invalid",
      });
    });

    it("rejects duplicate registered tags, several records and a mistyped version", () => {
      expect(classifyDmarcRecords(["v=DMARC1; p=none; p=reject"])).toEqual({
        reason: "duplicate_tag",
        status: "invalid",
      });
      expect(classifyDmarcRecords(["v=DMARC1; p=none", "v=DMARC1; p=reject"])).toEqual({
        reason: "multiple_records",
        status: "invalid",
      });
      expect(classifyDmarcRecords(["v=DMARC2; p=none"])).toEqual({
        reason: "invalid_version",
        status: "invalid",
      });
      // The version must be the first tag, so this record is not a DMARC candidate.
      expect(classifyDmarcRecords(["p=none; v=DMARC1"])).toEqual({ status: "missing" });
    });
  });

  describe("DKIM classification", () => {
    const rsa2048 = rsaKey(2048);
    const rsa1024 = rsaKey(1024);
    const rsa1024Pkcs1 = rsaKey(1024, "pkcs1");
    const rsa512 = rsaKey(512);
    const ed = ed25519Key();

    it("treats no records and unrelated TXT records, including a wildcard answer, as missing", () => {
      expect(classifyDkimRecords([])).toEqual({ status: "missing" });
      expect(
        classifyDkimRecords([
          "v=spf1 -all",
          "google-site-verification=abc",
          "v=DKIM2; p=abc",
          "p=abc; v=DKIM1",
          "plain text",
        ]),
      ).toEqual({ status: "missing" });
    });

    it("accepts versioned and unversioned RSA records, 1024-bit minimum and PKCS#1 keys", () => {
      expect(classifyDkimRecords([`v=DKIM1; k=rsa; p=${rsa2048}`])).toEqual({ status: "valid" });
      expect(classifyDkimRecords([`p=${rsa2048}`])).toEqual({ status: "valid" });
      expect(
        classifyDkimRecords([`v=DKIM1; p=${rsa1024}; t=y; n=notes; s=email; h=sha256:sha1`]),
      ).toEqual({
        status: "valid",
      });
      expect(classifyDkimRecords([`v=DKIM1;p=${rsa1024Pkcs1};`])).toEqual({ status: "valid" });
    });

    it("accepts base64 folded with whitespace", () => {
      const folded = rsa2048.replace(/(.{40})/gu, "$1 ");
      expect(classifyDkimRecords([`v=DKIM1; p=${folded}`])).toEqual({ status: "valid" });
    });

    it("rejects an RSA key below 1024 bits", () => {
      expect(classifyDkimRecords([`v=DKIM1; p=${rsa512}`])).toEqual({
        reason: "key_too_short",
        status: "invalid",
      });
    });

    it("validates Ed25519 keys as exactly 32 raw bytes", () => {
      expect(classifyDkimRecords([`v=DKIM1; k=ed25519; p=${ed.toString("base64")}`])).toEqual({
        status: "valid",
      });
      for (const length of [0, 31, 33, 64]) {
        const key = Buffer.alloc(length, 7).toString("base64");
        const result = classifyDkimRecords([`v=DKIM1; k=ed25519; p=${key}`]);
        expect(result).toEqual(
          length === 0
            ? { reason: "key_revoked", status: "invalid" }
            : { reason: "key_invalid", status: "invalid" },
        );
      }
      // An RSA key labelled as Ed25519 and vice versa are not accepted.
      expect(classifyDkimRecords([`v=DKIM1; k=ed25519; p=${rsa2048}`])).toEqual({
        reason: "key_invalid",
        status: "invalid",
      });
      expect(classifyDkimRecords([`v=DKIM1; k=rsa; p=${ed.toString("base64")}`])).toEqual({
        reason: "key_invalid",
        status: "invalid",
      });
    });

    it("reports revoked, missing, malformed and unsupported keys", () => {
      expect(classifyDkimRecords(["v=DKIM1; p="])).toEqual({
        reason: "key_revoked",
        status: "invalid",
      });
      expect(classifyDkimRecords(["v=DKIM1; k=rsa"])).toEqual({
        reason: "key_missing",
        status: "invalid",
      });
      expect(classifyDkimRecords(["v=DKIM1; p=!!!not base64!!!"])).toEqual({
        reason: "key_invalid",
        status: "invalid",
      });
      expect(classifyDkimRecords([`v=DKIM1; p=${rsa2048.slice(0, -3)}`])).toEqual({
        reason: "key_invalid",
        status: "invalid",
      });
      expect(classifyDkimRecords(["v=DKIM1; p=AAAA"])).toEqual({
        reason: "key_invalid",
        status: "invalid",
      });
      expect(classifyDkimRecords([`v=DKIM1; k=dsa; p=${rsa2048}`])).toEqual({
        reason: "key_type_unsupported",
        status: "invalid",
      });
    });

    it("rejects disallowed hashes and services, duplicate tags and malformed tag lists", () => {
      expect(classifyDkimRecords([`v=DKIM1; h=sha1; p=${rsa2048}`])).toEqual({
        reason: "hash_not_allowed",
        status: "invalid",
      });
      expect(classifyDkimRecords([`v=DKIM1; s=other; p=${rsa2048}`])).toEqual({
        reason: "service_not_allowed",
        status: "invalid",
      });
      expect(classifyDkimRecords([`v=DKIM1; p=${rsa2048}; p=${rsa2048}`])).toEqual({
        reason: "duplicate_tag",
        status: "invalid",
      });
      expect(classifyDkimRecords([`v=DKIM1; garbage; p=${rsa2048}`])).toEqual({
        reason: "malformed_record",
        status: "invalid",
      });
    });

    it("reports several candidates as invalid and ignores unrelated records beside one candidate", () => {
      expect(classifyDkimRecords([`v=DKIM1; p=${rsa2048}`, `p=${rsa2048}`])).toEqual({
        reason: "multiple_records",
        status: "invalid",
      });
      expect(
        classifyDkimRecords(["v=spf1 -all", "wildcard-text", `v=DKIM1; p=${rsa2048}`]),
      ).toEqual({ status: "valid" });
    });
  });

  describe("check with a resolver fake", () => {
    const rsa = rsaKey(2048);

    it("queries absolute names once per record and reports every record for a saved profile", async () => {
      const { applicationId, configId } = seedProfile({ selector: "Sel1" });
      const fake = fakeResolver({
        "_dmarc.example.com.": [["v=DMARC1; p=reject"]],
        "example.com.": [["v=spf1 -all"], ["unrelated"]],
        "sel1._domainkey.example.com.": [[`v=DKIM1; p=${rsa}`]],
      });

      const result = await runCheck({ applicationId, configId }, fake);

      expect(result).toEqual({
        applicationId,
        completedAt: "2026-12-14T10:11:12.345Z",
        configId,
        domain: "example.com",
        records: {
          dkim: { status: "valid" },
          dmarc: {
            policy: "reject",
            policyFallback: null,
            subdomainPolicyInvalid: false,
            status: "valid",
          },
          spf: { status: "valid" },
        },
        selector: "sel1",
        status: "completed",
      });
      expect(fake.queries.toSorted()).toEqual([
        "_dmarc.example.com.",
        "example.com.",
        "sel1._domainkey.example.com.",
      ]);
      expect(fake.createResolver).toHaveBeenCalledTimes(1);
      expect(fake.cancel).not.toHaveBeenCalled();
    });

    it("queries the IDNA form of an internationalized domain and a multi-label selector", async () => {
      const { applicationId, configId } = seedProfile({
        from: "user@Bücher.Example",
        selector: "s1.provider",
      });
      const fake = fakeResolver();

      const result = await runCheck({ applicationId, configId }, fake);

      expect(result.domain).toBe("xn--bcher-kva.example");
      expect(fake.queries.toSorted()).toEqual([
        "_dmarc.xn--bcher-kva.example.",
        "s1.provider._domainkey.xn--bcher-kva.example.",
        "xn--bcher-kva.example.",
      ]);
    });

    it("skips only DKIM when the selector is unset", async () => {
      const { applicationId, configId } = seedProfile();
      const fake = fakeResolver({ "example.com.": [["v=spf1 -all"]] });

      const result = await runCheck({ applicationId, configId }, fake);

      expect(result.records).toEqual({
        dkim: { status: "not_configured" },
        dmarc: { status: "missing" },
        spf: { status: "valid" },
      });
      expect(result.selector).toBeNull();
      expect(fake.queries.toSorted()).toEqual(["_dmarc.example.com.", "example.com."]);
    });

    it("restores the unset state after clearing the selector", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel1" });
      updateDashboardSenderDnsSelector(actor, { applicationId, configId, selector: "" });
      const fake = fakeResolver();

      const result = await runCheck({ applicationId, configId }, fake);

      expect(result.records.dkim).toEqual({ status: "not_configured" });
      expect(fake.queries).not.toContain("sel1._domainkey.example.com.");
    });

    it("joins TXT character strings within one record and keeps distinct records apart", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const half = Math.floor(rsa.length / 2);
      const fake = fakeResolver({
        "_dmarc.example.com.": [["v=DMARC1; p=", "reject"]],
        "example.com.": [["v=spf1 -al"], ["l"]],
        "sel._domainkey.example.com.": [["v=DKIM1; p=", rsa.slice(0, half), rsa.slice(half)]],
      });

      const split = await runCheck({ applicationId, configId }, fake);
      expect(split.records.dmarc).toMatchObject({ policy: "reject", status: "valid" });
      expect(split.records.dkim).toEqual({ status: "valid" });
      // Two separate records are never concatenated: the lone candidate has a bad mechanism.
      expect(split.records.spf).toEqual({ reason: "unknown_mechanism", status: "invalid" });

      const joined = await runCheck(
        { applicationId, configId },
        fakeResolver({ "example.com.": [["v=spf1 -al", "l"]] }),
      );
      expect(joined.records.spf).toEqual({ status: "valid" });
    });

    it("reports duplicate candidates per record as invalid", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const fake = fakeResolver({
        "_dmarc.example.com.": [["v=DMARC1; p=none"], ["v=DMARC1; p=none"]],
        "example.com.": [["v=spf1 -all"], ["v=spf1 -all"]],
        "sel._domainkey.example.com.": [[`v=DKIM1; p=${rsa}`], [`v=DKIM1; p=${rsa}`]],
      });

      const { records } = await runCheck({ applicationId, configId }, fake);

      for (const outcome of Object.values(records)) {
        expect(outcome).toEqual({ reason: "multiple_records", status: "invalid" });
      }
    });

    it("ignores an unrelated wildcard TXT answer at the DKIM name and the DMARC name", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const wildcard = [["v=spf1 -all"], ["verification=wildcard"]];
      const fake = fakeResolver({
        "_dmarc.example.com.": wildcard,
        "example.com.": [["v=spf1 -all"]],
        "sel._domainkey.example.com.": wildcard,
      });

      const { records } = await runCheck({ applicationId, configId }, fake);

      expect(records.dkim).toEqual({ status: "missing" });
      expect(records.dmarc).toEqual({ status: "missing" });
    });

    it("reports revoked, short and malformed keys through the check", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const name = "sel._domainkey.example.com.";

      const outcome = async (record) =>
        (await runCheck({ applicationId, configId }, fakeResolver({ [name]: [[record]] }))).records
          .dkim;

      expect(await outcome("v=DKIM1; p=")).toEqual({ reason: "key_revoked", status: "invalid" });
      expect(await outcome(`v=DKIM1; p=${rsaKey(512)}`)).toEqual({
        reason: "key_too_short",
        status: "invalid",
      });
      expect(await outcome("v=DKIM1; p=%%%")).toEqual({ reason: "key_invalid", status: "invalid" });
      expect(await outcome(`v=DKIM1; k=ed25519; p=${Buffer.alloc(31).toString("base64")}`)).toEqual(
        {
          reason: "key_invalid",
          status: "invalid",
        },
      );
    });

    it.each([
      ["ENOTFOUND", { status: "missing" }],
      ["ENODATA", { status: "missing" }],
    ])("treats %s as a missing record for each record", async (code, expected) => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const fake = fakeResolver({
        "_dmarc.example.com.": code,
        "example.com.": code,
        "sel._domainkey.example.com.": code,
      });

      const { records } = await runCheck({ applicationId, configId }, fake);

      expect(records).toEqual({ dkim: expected, dmarc: expected, spf: expected });
    });

    it("treats an empty successful answer as missing", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const fake = fakeResolver({
        "_dmarc.example.com.": [],
        "example.com.": [],
        "sel._domainkey.example.com.": [],
      });

      const { records } = await runCheck({ applicationId, configId }, fake);

      expect(records).toEqual({
        dkim: { status: "missing" },
        dmarc: { status: "missing" },
        spf: { status: "missing" },
      });
    });

    it.each([
      ["ETIMEOUT", "timeout"],
      ["ECANCELLED", "timeout"],
      ["ESERVFAIL", "server_failure"],
      ["EFORMERR", "server_failure"],
      ["EREFUSED", "refused"],
      ["EBADRESP", "malformed_reply"],
      ["ECONNREFUSED", "resolver_unavailable"],
      ["ESOMETHINGELSE", "resolver_unavailable"],
    ])("classifies resolver error %s as the DNS error %s", async (code, reason) => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const fake = fakeResolver({
        "_dmarc.example.com.": code,
        "example.com.": code,
        "sel._domainkey.example.com.": code,
      });

      const { records } = await runCheck({ applicationId, configId }, fake);

      const error = { reason, status: "dns_error" };
      expect(records).toEqual({ dkim: error, dmarc: error, spf: error });
    });

    it("classifies an error without a code as resolver unavailable and omits raw error text", async () => {
      const { applicationId, configId } = seedProfile();
      const fake = fakeResolver();
      fake.resolver.resolveTxt = async () => {
        throw new Error("secret resolver detail 10.0.0.53");
      };

      const result = await runCheck({ applicationId, configId }, fake);

      expect(result.records.spf).toEqual({ reason: "resolver_unavailable", status: "dns_error" });
      expect(JSON.stringify(result)).not.toContain("10.0.0.53");
    });

    it("preserves other results when one lookup fails and reports every record independently", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const fake = fakeResolver({
        "_dmarc.example.com.": [["v=DMARC1; p=bogus"]],
        "example.com.": "ETIMEOUT",
        "sel._domainkey.example.com.": [[`v=DKIM1; p=${rsa}`]],
      });

      const { records } = await runCheck({ applicationId, configId }, fake);

      expect(records).toEqual({
        dkim: { status: "valid" },
        dmarc: { reason: "policy_invalid", status: "invalid" },
        spf: { reason: "timeout", status: "dns_error" },
      });
    });

    it("applies one shared five-second deadline, cancels pending queries and keeps finished results", async () => {
      vi.useFakeTimers();
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const fake = fakeResolver({
        "_dmarc.example.com.": hang,
        "example.com.": [["v=spf1 -all"]],
        "sel._domainkey.example.com.": hang,
      });

      const pending = runCheck({ applicationId, configId }, fake);
      await vi.advanceTimersByTimeAsync(4999);
      expect(fake.cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(fake.cancel).toHaveBeenCalledTimes(1);
      expect(result.records).toEqual({
        dkim: { reason: "timeout", status: "dns_error" },
        dmarc: { reason: "timeout", status: "dns_error" },
        spf: { status: "valid" },
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("clears the deadline timer after a normal completion", async () => {
      vi.useFakeTimers();
      const { applicationId, configId } = seedProfile();

      await runCheck({ applicationId, configId }, fakeResolver());

      expect(vi.getTimerCount()).toBe(0);
    });

    it("stamps the completion time from the injected clock after the lookups", async () => {
      const { applicationId, configId } = seedProfile();
      const now = vi.fn(() => new Date("2027-07-01T00:00:00.000Z"));
      const fake = fakeResolver();

      const result = await runDashboardSenderDnsCheck(
        { applicationId, configId },
        { createResolver: fake.createResolver, now },
      );

      expect(result.completedAt).toBe("2027-07-01T00:00:00.000Z");
      expect(now).toHaveBeenCalledTimes(1);
    });

    it("returns missing and stale configuration problems without creating a resolver", async () => {
      const { applicationId, configId } = seedProfile();
      counter += 1;
      const admin = createApplicationAdmin(actor, "systemAdmin", { label: `Owner ${counter}` });
      const bare = createApplication(actor, "systemAdmin", {
        applicationAdminId: admin.id,
        label: `Bare ${counter}`,
      });
      const fake = fakeResolver();

      expect(await runCheck({ applicationId: bare.id, configId }, fake)).toEqual({
        status: "config_missing",
      });
      expect(await runCheck({ applicationId, configId: "stale" }, fake)).toEqual({
        status: "config_stale",
      });
      expect(fake.createResolver).not.toHaveBeenCalled();
    });

    it.each([
      ["user@[192.0.2.1]", "ip_literal"],
      ["user@192.0.2.1", "ip_literal"],
      ["user@localhost", "domain_invalid"],
      ["garbage", "address_invalid"],
    ])(
      "returns a configuration error for the stored sender %j without a lookup",
      async (from, reason) => {
        const { applicationId, configId } = seedProfile({ from, selector: "sel" });
        const fake = fakeResolver();

        expect(await runCheck({ applicationId, configId }, fake)).toEqual({
          applicationId,
          configId,
          reason,
          status: "configuration_error",
        });
        expect(fake.createResolver).not.toHaveBeenCalled();
      },
    );

    it("reports names that are too long as configuration errors without querying them", async () => {
      const label = "a".repeat(60);
      const domain = `${label}.${label}.${label}.${label}.com`;
      const { applicationId, configId } = seedProfile({ from: `x@${domain}`, selector: "sel" });
      const fake = fakeResolver();

      const { records } = await runCheck({ applicationId, configId }, fake);

      expect(records.dmarc).toEqual({ reason: "name_too_long", status: "configuration_error" });
      expect(records.dkim).toEqual({ reason: "name_too_long", status: "configuration_error" });
      expect(fake.queries).toEqual([`${domain}.`]);
    });

    it("reports an unusable stored selector as a configuration error without querying it", async () => {
      const { applicationId, configId } = seedProfile({ selector: "bad selector" });
      const fake = fakeResolver();

      const { records } = await runCheck({ applicationId, configId }, fake);

      expect(records.dkim).toEqual({ reason: "selector_invalid", status: "configuration_error" });
      expect(fake.queries.toSorted()).toEqual(["_dmarc.example.com.", "example.com."]);
    });

    it("checks a locked configuration", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      lockSmtpConfig(actor, "systemAdmin", configId);

      const result = await runCheck({ applicationId, configId }, fakeResolver());

      expect(result.status).toBe("completed");
    });

    it("writes nothing while checking", async () => {
      const { applicationId, configId } = seedProfile({ selector: "sel" });
      const before = getDatabase().prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n;

      await runCheck(
        { applicationId, configId },
        fakeResolver({ "example.com.": [["v=spf1 -all"]] }),
      );

      expect(getDatabase().prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n).toBe(before);
      expect(storedSelector(configId)).toBe("sel");
    });
  });

  describe("real Node resolver adapter against a loopback DNS fixture", () => {
    const typeTxt = 16;
    const typeCname = 5;
    let server;
    let port;
    let behaviours;
    let received;

    function encodeName(name) {
      const parts = name.split(".").filter(Boolean);
      return Buffer.concat([
        ...parts.map((part) => Buffer.concat([Buffer.from([part.length]), Buffer.from(part)])),
        Buffer.from([0]),
      ]);
    }

    function readName(message, offset) {
      const labels = [];
      let position = offset;
      while (message[position] !== 0) {
        labels.push(message.toString("ascii", position + 1, position + 1 + message[position]));
        position += message[position] + 1;
      }
      return { end: position + 1, name: labels.join(".").toLowerCase() };
    }

    function record(type, data) {
      const header = Buffer.alloc(10);
      header.writeUInt16BE(type, 0);
      header.writeUInt16BE(1, 2);
      header.writeUInt32BE(60, 4);
      header.writeUInt16BE(data.length, 8);
      return Buffer.concat([Buffer.from([0xc0, 0x0c]), header, data]);
    }

    function txtData(strings) {
      return Buffer.concat(
        strings.map((value) => Buffer.concat([Buffer.from([value.length]), Buffer.from(value)])),
      );
    }

    // A behaviour is { rcode?: number, drop?: true, cname?: string, txt?: string[][] }.
    function respond(message) {
      const { end, name } = readName(message, 12);
      const questionType = message.readUInt16BE(end);
      received.push({ name, type: questionType });
      const behaviour = behaviours[name];
      if (behaviour?.drop) {
        return null;
      }
      const header = Buffer.alloc(12);
      message.copy(header, 0, 0, 2);
      const answers = [];
      let rcode = behaviour === undefined ? 3 : (behaviour.rcode ?? 0);
      if (questionType !== typeTxt && behaviour !== undefined) {
        rcode = 0;
      } else if (rcode === 0) {
        if (behaviour.cname !== undefined) {
          answers.push(record(typeCname, encodeName(behaviour.cname)));
        }
        for (const strings of behaviour.txt ?? []) {
          answers.push(record(typeTxt, txtData(strings)));
        }
      }
      header.writeUInt16BE(0x8180 | rcode, 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(answers.length, 6);
      return Buffer.concat([header, message.subarray(12, end + 4), ...answers]);
    }

    beforeEach(async () => {
      behaviours = {};
      received = [];
      server = createSocket("udp4");
      server.on("message", (message, remote) => {
        const reply = respond(message);
        if (reply !== null) {
          server.send(reply, remote.port, remote.address);
        }
      });
      await new Promise((resolve) => {
        server.bind(0, "127.0.0.1", resolve);
      });
      port = server.address().port;
    });

    afterEach(async () => {
      await new Promise((resolve) => {
        server.close(resolve);
      });
    });

    function loopbackResolver() {
      const resolver = createSenderDnsResolver();
      resolver.setServers([`127.0.0.1:${port}`]);
      return resolver;
    }

    function runAgainstLoopback(ids) {
      return runDashboardSenderDnsCheck(ids, {
        createResolver: loopbackResolver,
        now: () => completedAt,
      });
    }

    it("follows a provider CNAME to the terminal TXT record and joins its character strings", async () => {
      const rsa = rsaKey(2048);
      const half = Math.floor(rsa.length / 2);
      behaviours = {
        "_dmarc.example.com": { txt: [["v=DMARC1; p=quarantine"]] },
        "example.com": { txt: [["v=spf1 include:_spf.example.net -all"], ["other"]] },
        "sel._domainkey.example.com": {
          cname: "sel.dkim.provider.example",
          txt: [[`v=DKIM1; p=${rsa.slice(0, half)}`, rsa.slice(half)]],
        },
      };
      const { applicationId, configId } = seedProfile({ selector: "sel" });

      const result = await runAgainstLoopback({ applicationId, configId });

      expect(result.records).toEqual({
        dkim: { status: "valid" },
        dmarc: {
          policy: "quarantine",
          policyFallback: null,
          subdomainPolicyInvalid: false,
          status: "valid",
        },
        spf: { status: "valid" },
      });
      expect(received.map((entry) => entry.name).toSorted()).toEqual([
        "_dmarc.example.com",
        "example.com",
        "sel._domainkey.example.com",
      ]);
      expect(received.every((entry) => entry.type === typeTxt)).toBe(true);
    });

    it("maps NXDOMAIN, NODATA, SERVFAIL and REFUSED through the real adapter", async () => {
      behaviours = {
        // NODATA: NOERROR without an answer.
        "_dmarc.example.com": { txt: [] },
        // NXDOMAIN is the fixture default for example.com's SPF name.
        "sel._domainkey.example.com": { rcode: 2 },
      };
      const { applicationId, configId } = seedProfile({ selector: "sel" });

      const servfail = await runAgainstLoopback({ applicationId, configId });
      expect(servfail.records).toEqual({
        dkim: { reason: "server_failure", status: "dns_error" },
        dmarc: { status: "missing" },
        spf: { status: "missing" },
      });

      behaviours["sel._domainkey.example.com"] = { rcode: 5 };
      const refused = await runAgainstLoopback({ applicationId, configId });
      expect(refused.records.dkim).toEqual({ reason: "refused", status: "dns_error" });
    });

    it("keeps results of answered lookups when one server never replies", async () => {
      behaviours = {
        "_dmarc.example.com": { drop: true },
        "example.com": { txt: [["v=spf1 -all"]] },
      };
      const { applicationId, configId } = seedProfile();

      const result = await runAgainstLoopback({ applicationId, configId });

      expect(result.records.spf).toEqual({ status: "valid" });
      expect(result.records.dmarc).toEqual({ reason: "timeout", status: "dns_error" });
      expect(result.records.dkim).toEqual({ status: "not_configured" });
    }, 20_000);

    it("cancels a real resolver at the shared deadline when two servers never reply", async () => {
      // Two dropping servers outlast the deadline: each try waits on both before the next one.
      const silent = createSocket("udp4");
      await new Promise((resolve) => {
        silent.bind(0, "127.0.0.1", resolve);
      });
      behaviours = {
        "_dmarc.example.com": { drop: true },
        "example.com": { txt: [["v=spf1 -all"]] },
      };
      const { applicationId, configId } = seedProfile();
      const cancelled = [];

      try {
        const started = performance.now();
        const result = await runDashboardSenderDnsCheck(
          { applicationId, configId },
          {
            createResolver: () => {
              const resolver = createSenderDnsResolver();
              resolver.setServers([`127.0.0.1:${port}`, `127.0.0.1:${silent.address().port}`]);
              const cancel = resolver.cancel.bind(resolver);
              resolver.cancel = () => {
                cancelled.push(performance.now() - started);
                cancel();
              };
              return resolver;
            },
            now: () => completedAt,
          },
        );
        const elapsed = performance.now() - started;

        expect(result.records.spf).toEqual({ status: "valid" });
        expect(result.records.dmarc).toEqual({ reason: "timeout", status: "dns_error" });
        expect(cancelled).toHaveLength(1);
        expect(cancelled[0]).toBeGreaterThanOrEqual(4900);
        expect(elapsed).toBeLessThan(5500);
      } finally {
        await new Promise((resolve) => {
          silent.close(resolve);
        });
      }
    }, 20_000);
  });
});
