import { incrementMetric, } from '@mavis/shared/local-runtime-logging/metric-registry';
/**
 * `ptc_inputs_call_total`: one count per `run_code` call that carried a
 * non-empty top-level `inputs` object, with how that call went. `modelLabels`
 * are the Turn's already resolved `provider` / `model`; the registry bounds
 * them on ingest, so they are optional keys and never empty values.
 */
export function reportPtcInputsMetric(metrics, status, surface, modelLabels = {}) {
    incrementMetric(metrics, 'ptc_inputs_call_total', 1, {
        surface,
        status,
        ...(modelLabels.provider === undefined ? {} : { provider: modelLabels.provider }),
        ...(modelLabels.model === undefined ? {} : { model: modelLabels.model }),
    });
}
export function reportPtcStoreMetrics(metrics, counts, surface) {
    if (counts.writes)
        incrementMetric(metrics, 'ptc_store_write_total', counts.writes, { surface });
    if (counts.loads)
        incrementMetric(metrics, 'ptc_store_load_total', counts.loads, { surface });
}
//# sourceMappingURL=ptc-store-metrics.js.map