import { defineConfig } from "vitest/config";

// Tests JS: scripts/ y la logica del proceso main que no depende de Electron
// (electron/*.test.mjs, node puro, sin DOM), mas las funciones puras de
// src/shared. Si se agregan tests de src/ que necesiten DOM, ahi se cambia
// environment o se usa un config aparte.
export default defineConfig({
  test: {
    environment: "node",
    include: [
      "scripts/**/*.test.{js,mjs,cjs}",
      "electron/**/*.test.{js,mjs,cjs}",
      "src/shared/**/*.test.{js,mjs}"
    ],
    passWithNoTests: false
  }
});
