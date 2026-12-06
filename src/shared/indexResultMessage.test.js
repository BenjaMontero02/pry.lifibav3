import { describe, expect, it } from "vitest";
import { describeIndexResult } from "./indexResultMessage";

describe("describeIndexResult", () => {
  it("con todo ya analizado no dice que encontro 0 rostros: muestra el catalogo", () => {
    const message = describeIndexResult({
      detectionMode: "precise",
      stats: { processedPhotos: 526, photosProcessedForIndexing: 0, newFacesIndexed: 0, totalPhotos: 526, totalEmbeddingsInIndex: 1975 }
    });

    expect(message).toBe(
      "Catálogo al día (detección precisa): no había fotos nuevas para analizar. Catálogo: 526 fotos, 1.975 rostros."
    );
  });

  it("separa lo analizado en la corrida del total del catalogo", () => {
    const message = describeIndexResult({
      stats: { processedPhotos: 526, photosProcessedForIndexing: 126, newFacesIndexed: 480, totalPhotos: 526, totalEmbeddingsInIndex: 1975, retriedPhotos: 2 }
    });

    expect(message).toBe(
      "Análisis completo: 126 fotos analizadas (2 reintentadas), 480 rostros nuevos. Catálogo: 526 fotos, 1.975 rostros."
    );
  });

  it("avisa el reanalisis completo y el modelo de respaldo", () => {
    const message = describeIndexResult({
      embeddingBackendFallback: "modelo ausente",
      stats: { photosProcessedForIndexing: 1, newFacesIndexed: 1, totalPhotos: 1, totalEmbeddingsInIndex: 1, indexRebuilt: true }
    });

    expect(message).toBe(
      "Análisis completo: 1 foto analizada, 1 rostro nuevo. Catálogo: 1 foto, 1 rostro. Se reanalizó todo el catálogo. " +
        "Atención: se usó el modelo de respaldo porque el principal no cargó (modelo ausente)."
    );
  });
});
