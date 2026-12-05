/**
 * Results' work queues (drained by the results worker):
 *   results.import  import a normalisation snapshot   jobId "import-{normalisationVersionId}"
 *   results.build   build a result revision           jobId "build-{revisionId}"
 */
export const RESULTS_QUEUES = {
  import: 'results.import',
  build: 'results.build',
} as const;
