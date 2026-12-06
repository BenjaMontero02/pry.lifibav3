import { formatCount } from "./formatters";

function countPhotos(count) {
  return `${formatCount(count)} ${count === 1 ? "foto" : "fotos"}`;
}

function countFaces(count) {
  return `${formatCount(count)} ${count === 1 ? "rostro" : "rostros"}`;
}

// Mensaje al terminar un indexado. Separa lo que hizo ESTA corrida (fotos que
// realmente se analizaron y rostros nuevos) del total del catalogo: mostrar
// "526 fotos revisadas, 0 rostros encontrados" cuando todo ya estaba analizado
// hacia creer que el catalogo habia quedado vacio.
export function describeIndexResult(result) {
  const stats = result?.stats || {};
  const analyzed = Number(stats.photosProcessedForIndexing || 0);
  const newFaces = Number(stats.newFacesIndexed || 0);
  const totalPhotos = Number(stats.totalPhotos || 0);
  const totalFaces = Number(stats.totalEmbeddingsInIndex || 0);
  const retried = Number(stats.retriedPhotos || 0);

  const modeText = result?.detectionMode === "precise" ? " (detección precisa)" : "";
  const catalogText = `Catálogo: ${countPhotos(totalPhotos)}, ${countFaces(totalFaces)}.`;
  const rebuiltText = stats.indexRebuilt ? " Se reanalizó todo el catálogo." : "";
  // Si AdaFace no cargo, Python cae a InsightFace: funciona pero con menos
  // precision, y el operador tiene que enterarse.
  const fallbackReason = result?.embeddingBackendFallback;
  const fallbackText = fallbackReason
    ? ` Atención: se usó el modelo de respaldo porque el principal no cargó (${fallbackReason}).`
    : "";

  if (analyzed === 0) {
    return `Catálogo al día${modeText}: no había fotos nuevas para analizar. ${catalogText}${fallbackText}`;
  }

  const retriedText = retried > 0 ? ` (${formatCount(retried)} reintentadas)` : "";
  const analyzedText = `${countPhotos(analyzed)} ${analyzed === 1 ? "analizada" : "analizadas"}${retriedText}`;
  const newFacesText = `${countFaces(newFaces)} ${newFaces === 1 ? "nuevo" : "nuevos"}`;
  return `Análisis completo${modeText}: ${analyzedText}, ${newFacesText}. ${catalogText}${rebuiltText}${fallbackText}`;
}
