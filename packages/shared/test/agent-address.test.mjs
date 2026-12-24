import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SESSION_ADDRESS_PREFIX, isSessionAddressLabel, sessionAddressLabel } from "../dist/index.js";

describe("session address labels (task-less senders/targets of ask_agent)", () => {
  it("round-trips and does not mistake a real task id for a session label", () => {
    assert.equal(SESSION_ADDRESS_PREFIX, "session:");
    assert.equal(sessionAddressLabel("abc-123"), "session:abc-123");
    assert.equal(isSessionAddressLabel("session:abc-123"), true);
    assert.equal(isSessionAddressLabel("task-a"), false);
    assert.equal(isSessionAddressLabel(""), false);
    assert.equal(isSessionAddressLabel(null), false);
    assert.equal(isSessionAddressLabel(undefined), false);
  });
});
