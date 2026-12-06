"use strict";

// Reloj que solo cuenta el tiempo que el proceso estuvo despierto.
//
// Los timeouts de "Python no responde" se median con setTimeout, que al
// despertar la computadora vence como si el tiempo suspendido hubiera sido de
// trabajo: una notebook que se durmio a mitad de un indexado mataba un backend
// que estaba sano. Este reloj avanza con un latido corto; un salto largo entre
// latidos es una suspension y no se cuenta (como mucho se suma un par de latidos).

const DEFAULT_TICK_MS = 5_000;

function createAwakeClock({ tickMs = DEFAULT_TICK_MS, now = Date.now } = {}) {
  let awakeMs = 0;
  let lastTickAt = now();
  const maxStepMs = tickMs * 2;

  const tick = () => {
    const current = now();
    awakeMs += Math.min(Math.max(0, current - lastTickAt), maxStepMs);
    lastTickAt = current;
    return awakeMs;
  };

  const interval = setInterval(tick, tickMs);
  interval.unref?.();

  return {
    // Milisegundos despierto desde que se creo el reloj.
    read: tick,
    // Margen de error de una medicion: lo que puede sumar de mas tras una suspension.
    toleranceMs: maxStepMs,
    stop: () => clearInterval(interval)
  };
}

module.exports = { createAwakeClock };
