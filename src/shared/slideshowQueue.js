// Orden del protector de pantalla: todas las fotos en orden aleatorio, sin
// repetir ninguna hasta haber pasado todas. Al empezar una vuelta nueva la
// primera nunca es la misma que la ultima de la vuelta anterior.

function shuffle(items, random) {
  const copy = items.slice();
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

export function createSlideshowQueue(random = Math.random) {
  let items = [];
  let order = [];
  let position = 0;
  let last = null;

  return {
    /** Reemplaza las fotos (por ejemplo, se importaron nuevas). Arranca otra vuelta. */
    setItems(nextItems) {
      items = Array.from(new Set(nextItems));
      order = [];
      position = 0;
    },
    size() {
      return items.length;
    },
    /** La siguiente foto, o null si no hay ninguna. */
    next() {
      if (items.length === 0) {
        return null;
      }
      if (position >= order.length) {
        order = shuffle(items, random);
        if (order.length > 1 && order[0] === last) {
          [order[0], order[order.length - 1]] = [order[order.length - 1], order[0]];
        }
        position = 0;
      }
      last = order[position];
      position += 1;
      return last;
    },
    /** True cuando la proxima llamada a next() empieza una vuelta nueva. */
    atEndOfRound() {
      return position >= order.length;
    }
  };
}
