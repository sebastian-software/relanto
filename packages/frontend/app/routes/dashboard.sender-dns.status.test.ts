import type { SenderDnsSettings } from "@relanto/backend";

import { describe, expect, it } from "vitest";

import {
  CHECK_SENDER_DNS_INTENT,
  isSenderDnsCheckActionData,
  isSenderDnsSelectorActionData,
  UPDATE_SENDER_DNS_SELECTOR_INTENT,
} from "./dashboard.sender-dns.shared";
import { getSelectorStatus } from "./dashboard.sender-dns.status";

const settings: SenderDnsSettings = {
  applicationId: "app_1",
  configId: "cfg_1",
  domain: "example.com",
  domainError: null,
  locked: false,
  selector: null,
};

describe("sender DNS action data guards", () => {
  it("rejects the shared action's echo of an unsupported intent", () => {
    const echo = {
      formError: "This action is not supported.",
      formKey: "x",
      intent: UPDATE_SENDER_DNS_SELECTOR_INTENT,
      ok: false,
      values: {},
    };
    expect(isSenderDnsSelectorActionData(echo)).toBe(false);
    expect(isSenderDnsCheckActionData({ ...echo, intent: CHECK_SENDER_DNS_INTENT })).toBe(false);
  });

  it("accepts handled responses", () => {
    expect(
      isSenderDnsSelectorActionData({
        configId: "cfg_1",
        intent: UPDATE_SENDER_DNS_SELECTOR_INTENT,
        result: { status: "locked" },
      }),
    ).toBe(true);
    expect(
      isSenderDnsCheckActionData({ intent: CHECK_SENDER_DNS_INTENT, result: { status: "failed" } }),
    ).toBe(true);
  });

  it("requires a config ID on selector responses", () => {
    expect(
      isSenderDnsSelectorActionData({
        intent: UPDATE_SENDER_DNS_SELECTOR_INTENT,
        result: { status: "locked" },
      }),
    ).toBe(false);
  });
});

describe("getSelectorStatus", () => {
  const rejected = {
    configId: "cfg_1",
    intent: UPDATE_SENDER_DNS_SELECTOR_INTENT,
    result: { reason: "selector_invalid", status: "invalid_selector" },
  } as const;

  it("describes a rejection for the current configuration", () => {
    expect(getSelectorStatus(rejected, settings)).toBe(
      "The selector was not saved. Correct the value and try again.",
    );
  });

  it("drops a rejection once the configuration has changed", () => {
    expect(getSelectorStatus(rejected, { ...settings, configId: "cfg_2" })).toBe("");
    expect(getSelectorStatus(rejected, null)).toBe("");
  });
});
