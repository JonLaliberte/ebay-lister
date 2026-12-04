import { expect, it } from "vitest";
import { fromJson, toJson } from "@/lib/server/json";

it("stores undefined and null as SQL NULL", () => {
  expect(toJson(undefined)).toBeNull();
  expect(toJson(null)).toBeNull();
});

it("serializes values, including falsy ones", () => {
  expect(toJson({ a: 1, b: ["x"] })).toBe('{"a":1,"b":["x"]}');
  expect(toJson([])).toBe("[]");
  expect(toJson("")).toBe('""');
  expect(toJson(0)).toBe("0");
  expect(toJson(false)).toBe("false");
});

it("round-trips through fromJson", () => {
  const value = { title: "Canon R5 “mint”", photos: ["a", "b"], price: 12.5 };
  expect(fromJson(toJson(value), null)).toEqual(value);
});

it("returns the fallback for NULL, empty text and a stored JSON null", () => {
  expect(fromJson(null, [] as string[])).toEqual([]);
  expect(fromJson(undefined, "none")).toBe("none");
  expect(fromJson("", 7)).toBe(7);
  expect(fromJson("null", { empty: true })).toEqual({ empty: true });
});

it("keeps stored falsy values instead of replacing them with the fallback", () => {
  expect(fromJson("0", 5)).toBe(0);
  expect(fromJson("false", true)).toBe(false);
  expect(fromJson('""', "fallback")).toBe("");
  expect(fromJson("[]", ["x"])).toEqual([]);
});

it("returns the fallback for damaged text instead of throwing", () => {
  expect(fromJson("{not json", ["safe"])).toEqual(["safe"]);
});
