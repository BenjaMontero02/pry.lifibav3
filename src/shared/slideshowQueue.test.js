import { describe, expect, it } from "vitest";
import { createSlideshowQueue } from "./slideshowQueue";

function seeded(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe("createSlideshowQueue", () => {
  it("pasa todas las fotos una vez por vuelta, sin repetir", () => {
    const queue = createSlideshowQueue(seeded(7));
    const photos = Array.from({ length: 30 }, (_value, index) => `foto-${index}`);
    queue.setItems(photos);

    for (let round = 0; round < 3; round += 1) {
      const seen = Array.from({ length: photos.length }, () => queue.next());
      expect(new Set(seen).size).toBe(photos.length);
      expect(queue.atEndOfRound()).toBe(true);
    }
  });

  it("no repite la misma foto entre el final de una vuelta y el comienzo de la otra", () => {
    for (let seed = 1; seed < 60; seed += 1) {
      const queue = createSlideshowQueue(seeded(seed));
      queue.setItems(["a", "b", "c"]);
      let previous = null;
      for (let step = 0; step < 30; step += 1) {
        const current = queue.next();
        expect(current).not.toBe(previous);
        previous = current;
      }
    }
  });

  it("sin fotos devuelve null y con una sola la repite", () => {
    const queue = createSlideshowQueue();
    expect(queue.next()).toBeNull();
    queue.setItems(["unica", "unica"]);
    expect(queue.size()).toBe(1);
    expect([queue.next(), queue.next()]).toEqual(["unica", "unica"]);
  });
});
