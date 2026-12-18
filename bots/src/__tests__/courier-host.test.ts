import { describe, expect, it } from "bun:test";
import { DEFAULT_HOST } from "@tinycloud/courier";
import { courierHost } from "../courier/host";

describe("Courier host", () => {
  it("is TinyCloud's node unless COURIER_HOST names another node origin", () => {
    expect(courierHost({})).toBe(DEFAULT_HOST);
    expect(courierHost({ COURIER_HOST: "" })).toBe(DEFAULT_HOST);
    expect(courierHost({ COURIER_HOST: "https://personal-node.example/" })).toBe("https://personal-node.example");
    expect(courierHost({ COURIER_HOST: "http://localhost:8000" })).toBe("http://localhost:8000");
  });

  it("refuses a COURIER_HOST that is not a node origin", () => {
    for (const value of ["personal-node.example", "http://personal-node.example", "https://personal-node.example/path", "https://user:pass@personal-node.example"]) {
      expect(() => courierHost({ COURIER_HOST: value })).toThrow("COURIER_HOST must be a node origin");
    }
  });
});
