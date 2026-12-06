"use strict";

// Ajustes recomendados para imprimir fotos en papel fotográfico A4: la mejor
// calidad que no hace esperar de más. Se arman a partir de las opciones que
// ofrece el driver (lpoptions -l), así que solo se proponen valores que la
// impresora acepta.
//
//   HP (OutputMode / MediaType hp-*): papel fotográfico HP y calidad "normal".
//     "best" casi duplica el tiempo y en papel fotográfico la diferencia es
//     mínima; ColorSmart es el manejo de color de HP para fotos.
//   Epson (EPIJ_*): Premium Photo Paper Glossy en modo "Avanzado", porque en
//     "Automático" el driver ignora la calidad elegida. Calidad "Calidad"
//     (305), un punto debajo de las dos más lentas, impresión de alta
//     velocidad (bidireccional) y la hoja armada a 720 ppp. EPIJ_Size y
//     EPIJ_Medi repiten PageSize y MediaType: el driver de Epson usa los
//     suyos, así que van iguales.
//   AirPrint / IPP genérico: papel fotográfico brillante y calidad normal.

const PREFERRED_PAGE_SIZE = "A4";

function hasChoice(option, value) {
  return Boolean(option?.choices?.some((choice) => choice.value === value));
}

function choiceByLabel(option, label) {
  return option?.choices?.find((choice) => choice.label === label) || null;
}

function recommendedPrinterSettings(options) {
  const byKey = new Map((Array.isArray(options) ? options : []).map((option) => [option.key, option]));
  const recommended = {};
  const set = (key, value) => {
    if (hasChoice(byKey.get(key), value)) recommended[key] = value;
  };

  set("PageSize", PREFERRED_PAGE_SIZE);

  if (byKey.has("EPIJ_Qual")) {
    // Epson
    const pageSize = byKey.get("PageSize");
    const pageLabel = pageSize?.choices?.find((choice) => choice.value === recommended.PageSize)?.label;
    const epsonSize = pageLabel ? choiceByLabel(byKey.get("EPIJ_Size"), pageLabel) : null;
    if (epsonSize) recommended.EPIJ_Size = epsonSize.value;
    const glossy = (byKey.get("EPIJ_Medi")?.choices || []).find((choice) => /glossy|brillante/i.test(choice.label));
    if (glossy) {
      recommended.EPIJ_Medi = glossy.value;
      set("MediaType", glossy.value);
    }
    set("EPIJ_Mode", "3");
    set("EPIJ_Qual", "305");
    // Sin el diálogo de macOS (que la sube según la calidad) la hoja se arma a
    // la resolución por defecto del PPD, 360 ppp: poco para una foto.
    set("Resolution", "720x720dpi");
    set("EPIJ_OPT_Bi_D", "1");
    set("EPIJ_Ink_", "1");
  } else if (byKey.has("OutputMode") && hasChoice(byKey.get("MediaType"), "hp-photo-paper")) {
    // HP con driver del fabricante
    set("MediaType", "hp-photo-paper");
    set("OutputMode", "normal");
    set("HPColorMode", "colorsmart");
  } else {
    // AirPrint / IPP
    const media = byKey.get("MediaType") || byKey.get("media-type");
    const glossy = (media?.choices || []).find((choice) => /photographic-glossy|glossy/i.test(choice.value));
    if (media && glossy) recommended[media.key] = glossy.value;
    for (const key of ["cupsPrintQuality", "print-quality"]) {
      const option = byKey.get(key);
      const normal = (option?.choices || []).find((choice) => /^(normal|4)$/i.test(choice.value));
      if (normal) recommended[key] = normal.value;
    }
  }

  return { options: recommended, scaling: "fit", margins: "even" };
}

// Opciones que el driver de Epson repite con otro nombre: al cambiar una hay
// que cambiar la otra o el driver imprime con la que quedó vieja.
const PAIRED_OPTIONS = [
  ["PageSize", "EPIJ_Size"],
  ["MediaType", "EPIJ_Medi"]
];

module.exports = { recommendedPrinterSettings, PAIRED_OPTIONS };
