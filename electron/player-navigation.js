"use strict";

// Que foto mostrar en la pantalla del jugador despues de un pedido de
// navegacion. Lo pueden pedir el operador (botones y flechas en su pantalla) o
// el jugador (flechas, miniaturas o deslizar en la suya): main es el unico que
// decide, asi las dos pantallas quedan siempre en la misma foto.
//   action "next" / "prev": avanza o retrocede, y da la vuelta en los extremos.
//   action "goto": va a `index` (acotado al rango).

function clampIndex(index, total) {
  if (total <= 0) return 0;
  const number = Math.trunc(Number(index));
  if (!Number.isFinite(number)) return 0;
  return Math.min(Math.max(number, 0), total - 1);
}

function resolvePlayerNavigation(currentIndex, total, request) {
  const count = Math.max(0, Math.trunc(Number(total)) || 0);
  if (count === 0) return 0;
  const current = clampIndex(currentIndex, count);
  const action = request?.action;
  if (action === "next") return (current + 1) % count;
  if (action === "prev") return (current - 1 + count) % count;
  if (action === "goto") return clampIndex(request.index, count);
  return current;
}

module.exports = { resolvePlayerNavigation, clampIndex };
