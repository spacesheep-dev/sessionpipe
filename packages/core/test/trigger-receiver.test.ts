// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { receiverName } from "../src/index.js";

describe("receiverName", () => {
  it("is the host and a port that is not the default, lowercase", () => {
    expect(receiverName("https://Board.Example:443/x")).toBe("board.example");
    expect(receiverName("https://board.example:8443/api/sessionpipe/v1/control")).toBe("board.example:8443");
    expect(receiverName("localhost:8891")).toBe("localhost:8891");
    expect(receiverName("http://localhost:8891/")).toBe("localhost:8891");
  });
  it("is no name for a bracketed IPv6 address or a broken address", () => {
    expect(receiverName("http://[::1]:80")).toBeNull();
    expect(receiverName("http://[bad")).toBeNull();
    expect(receiverName("file:///etc/passwd")).toBeNull();
  });
});
