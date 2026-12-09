import { describe, expect, it } from "vitest";
import { isUserAllowed } from "../src/decision/allowlist.js";

const owner = "111";
const friend = "222";
const stranger = "333";

describe("allowlist", () => {
  it("allows only the account owner when the list is empty", () => {
    expect(isUserAllowed(owner, owner, [])).toBe(true);
    expect(isUserAllowed(friend, owner, [])).toBe(false);
    expect(isUserAllowed(stranger, owner, [])).toBe(false);
  });

  it("allows the owner and the configured ids", () => {
    expect(isUserAllowed(owner, owner, [friend])).toBe(true);
    expect(isUserAllowed(friend, owner, [friend])).toBe(true);
    expect(isUserAllowed(stranger, owner, [friend])).toBe(false);
  });

  it("still allows the owner when the list forgets them", () => {
    expect(isUserAllowed(owner, owner, [friend])).toBe(true);
  });
});
