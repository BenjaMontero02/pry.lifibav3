import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { recommendedPrinterSettings } = require("./printer-presets.js");

const option = (key, values, labels = {}) => ({
  key,
  label: key,
  defaultValue: values[0],
  choices: values.map((value) => ({ value, label: labels[value] || value }))
});

describe("printer presets", () => {
  it("Epson: papel brillante, modo avanzado, calidad y 720 ppp, con las opciones repetidas iguales", () => {
    const { options } = recommendedPrinterSettings([
      option("PageSize", ["Letter", "A4"], { A4: "A4", Letter: "Carta" }),
      option("EPIJ_Size", ["4", "1"], { 1: "A4", 4: "Carta" }),
      option("EPIJ_Medi", ["0", "13"], { 0: "Papel normal", 13: "Premium Photo Paper Glossy" }),
      option("MediaType", ["0", "13"]),
      option("EPIJ_Mode", ["0", "3"]),
      option("EPIJ_Qual", ["303", "305", "307"]),
      option("Resolution", ["360x360dpi", "720x720dpi"]),
      option("EPIJ_OPT_Bi_D", ["0", "1"]),
      option("EPIJ_Ink_", ["1", "0"])
    ]);
    expect(options).toEqual({
      PageSize: "A4",
      EPIJ_Size: "1",
      EPIJ_Medi: "13",
      MediaType: "13",
      EPIJ_Mode: "3",
      EPIJ_Qual: "305",
      Resolution: "720x720dpi",
      EPIJ_OPT_Bi_D: "1",
      EPIJ_Ink_: "1"
    });
  });

  it("HP: papel fotográfico HP, calidad normal y ColorSmart", () => {
    const { options, scaling, margins } = recommendedPrinterSettings([
      option("PageSize", ["Letter", "A4"]),
      option("MediaType", ["plain-paper", "hp-photo-paper"]),
      option("OutputMode", ["high-speed-draft", "normal", "best"]),
      option("HPColorMode", ["colorsmart", "grayscale"])
    ]);
    expect(options).toEqual({
      PageSize: "A4",
      MediaType: "hp-photo-paper",
      OutputMode: "normal",
      HPColorMode: "colorsmart"
    });
    expect({ scaling, margins }).toEqual({ scaling: "fit", margins: "even" });
  });

  it("no propone valores que el driver no ofrece", () => {
    const { options } = recommendedPrinterSettings([option("PageSize", ["Letter"])]);
    expect(options).toEqual({});
  });
});
