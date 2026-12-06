import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { resolvePlayerNavigation } = require("./player-navigation.js");

describe("resolvePlayerNavigation", () => {
  it("avanza y retrocede dando la vuelta en los extremos", () => {
    expect(resolvePlayerNavigation(0, 3, { action: "next" })).toBe(1);
    expect(resolvePlayerNavigation(2, 3, { action: "next" })).toBe(0);
    expect(resolvePlayerNavigation(0, 3, { action: "prev" })).toBe(2);
  });

  it("va a una foto puntual, acotada al rango", () => {
    expect(resolvePlayerNavigation(0, 5, { action: "goto", index: 3 })).toBe(3);
    expect(resolvePlayerNavigation(0, 5, { action: "goto", index: 99 })).toBe(4);
    expect(resolvePlayerNavigation(2, 5, { action: "goto", index: -1 })).toBe(0);
    expect(resolvePlayerNavigation(2, 5, { action: "goto", index: "x" })).toBe(0);
  });

  it("sin fotos o con un pedido desconocido no se mueve", () => {
    expect(resolvePlayerNavigation(4, 0, { action: "next" })).toBe(0);
    expect(resolvePlayerNavigation(1, 3, { action: "borrar" })).toBe(1);
    expect(resolvePlayerNavigation(9, 3, null)).toBe(2);
  });
});
