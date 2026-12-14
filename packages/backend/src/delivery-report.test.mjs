import { describe, expect, it } from "vitest";

import { matchRecipientOutcome, parseDeliveryReport } from "./delivery-report.ts";

const RECIPIENT = "Recipient+tag@example.com";
const REPORT_FIELDS = ["Reporting-MTA: dns; relay.example.com", "Original-Envelope-Id: envelope-1"];
const FAILED_BLOCK = [
  `Original-Recipient: rfc822; ${RECIPIENT}`,
  "Final-Recipient: rfc822; alias@example.net",
  "Action: failed",
  "Status: 5.1.1",
];

function createReport(
  groups,
  { reportType = "delivery-status", statusType = "message/delivery-status" } = {},
) {
  return Buffer.from(
    [
      "From: mailer-daemon@relay.example.com",
      "MIME-Version: 1.0",
      `Content-Type: multipart/report; report-type=${reportType}; boundary="b1"`,
      "",
      "--b1",
      "Content-Type: text/plain",
      "",
      "Delivery failed.",
      "--b1",
      `Content-Type: ${statusType}`,
      "",
      groups.map((group) => group.join("\r\n")).join("\r\n\r\n"),
      "",
      "--b1",
      "Content-Type: message/rfc822",
      "",
      "Content-Type: message/delivery-status",
      "",
      "Original-Envelope-Id: envelope-from-returned-content",
      "--b1--",
      "",
    ].join("\r\n"),
  );
}

async function outcome(groups, recipient = RECIPIENT) {
  const report = await parseDeliveryReport(createReport(groups));
  return report && matchRecipientOutcome(report, recipient);
}

describe("parseDeliveryReport", () => {
  it("reads the second direct part of a delivery report, including folded fields", async () => {
    const report = await parseDeliveryReport(
      createReport([
        REPORT_FIELDS,
        [...FAILED_BLOCK, "Diagnostic-Code: smtp; 550 5.1.1", "  no such user"],
      ]),
    );

    expect(report).toEqual({
      envelopeId: "envelope-1",
      recipients: [
        {
          action: "failed",
          finalRecipient: "rfc822; alias@example.net",
          originalRecipient: `rfc822; ${RECIPIENT}`,
          status: "5.1.1",
        },
      ],
    });
  });

  it.each([
    ["a missing envelope ID", [["Reporting-MTA: dns; relay.example.com"], FAILED_BLOCK]],
    [
      "a duplicate envelope ID",
      [[...REPORT_FIELDS, "Original-Envelope-Id: envelope-2"], FAILED_BLOCK],
    ],
    ["no recipient block", [REPORT_FIELDS]],
    ["a missing Final-Recipient", [REPORT_FIELDS, [FAILED_BLOCK[0], ...FAILED_BLOCK.slice(2)]]],
    ["a duplicate Status", [REPORT_FIELDS, [...FAILED_BLOCK, "Status: 5.1.2"]]],
    ["a duplicate Action", [REPORT_FIELDS, [...FAILED_BLOCK, "Action: failed"]]],
    ["a duplicate Original-Recipient", [REPORT_FIELDS, [...FAILED_BLOCK, FAILED_BLOCK[0]]]],
    ["a malformed Status", [REPORT_FIELDS, [...FAILED_BLOCK.slice(0, 3), "Status: 550"]]],
    ["a line that is no field", [REPORT_FIELDS, [...FAILED_BLOCK, "no field here"]]],
  ])("rejects a report with %s", async (_label, groups) => {
    await expect(parseDeliveryReport(createReport(groups))).resolves.toBeUndefined();
  });

  it("rejects other message structures", async () => {
    const groups = [REPORT_FIELDS, FAILED_BLOCK];

    for (const source of [
      createReport(groups, { reportType: "disposition-notification" }),
      createReport(groups, { statusType: "text/plain" }),
      Buffer.from("Subject: hello\r\n\r\nOriginal-Envelope-Id: envelope-1\r\n"),
      Buffer.alloc(0),
    ]) {
      await expect(parseDeliveryReport(source)).resolves.toBeUndefined();
    }
  });
});

describe("matchRecipientOutcome", () => {
  it.each([
    ["failed", "5.1.1", { disposition: "bounced", statusCode: "5.1.1" }],
    ["failed", "4.4.7", { disposition: "bounced", statusCode: "4.4.7" }],
    ["delayed", "4.4.1", { disposition: "delayed", statusCode: "4.4.1" }],
    ["delayed", "5.4.1", "unmatched"],
    ["delivered", "2.0.0", "unmatched"],
  ])("maps action %s with status %s", async (action, status, expected) => {
    const block = [...FAILED_BLOCK.slice(0, 2), `Action: ${action}`, `Status: ${status}`];

    await expect(outcome([REPORT_FIELDS, block])).resolves.toEqual(expected);
  });

  it("prefers Original-Recipient and compares the local part exactly", async () => {
    const finalOnly = (address) => [`Final-Recipient: ${address}`, ...FAILED_BLOCK.slice(2)];
    const bounced = { disposition: "bounced", statusCode: "5.1.1" };

    await expect(outcome([REPORT_FIELDS, FAILED_BLOCK], "alias@example.net")).resolves.toBe(
      "unmatched",
    );
    await expect(
      outcome([REPORT_FIELDS, finalOnly("rfc822; Recipient+tag@EXAMPLE.com")]),
    ).resolves.toEqual(bounced);
    await expect(
      outcome([REPORT_FIELDS, finalOnly("rfc822; recipient+tag@example.com")]),
    ).resolves.toBe("unmatched");
    await expect(outcome([REPORT_FIELDS, finalOnly(`x400; ${RECIPIENT}`)])).resolves.toBe(
      "unmatched",
    );
    await expect(
      outcome([
        REPORT_FIELDS,
        ["Original-Recipient: rfc822;Recipient+2Btag@example.com", ...FAILED_BLOCK.slice(1)],
      ]),
    ).resolves.toEqual(bounced);
  });

  it("ignores unrelated blocks and skips conflicting ones", async () => {
    const unrelated = [
      "Final-Recipient: rfc822; other@example.com",
      "Action: delayed",
      "Status: 4.0.0",
    ];
    const conflicting = [...FAILED_BLOCK.slice(0, 3), "Status: 5.2.2"];

    await expect(outcome([REPORT_FIELDS, unrelated, FAILED_BLOCK])).resolves.toEqual({
      disposition: "bounced",
      statusCode: "5.1.1",
    });
    await expect(outcome([REPORT_FIELDS, FAILED_BLOCK, conflicting])).resolves.toBe("conflicting");
  });
});
