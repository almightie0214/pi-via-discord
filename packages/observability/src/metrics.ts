// docs/15-observability-spec.md §4.3 — in-memory metric registry.

export interface Counter {
  inc(by?: number): void;
  value(): number;
}

export interface HistogramSnapshot {
  count: number;
  sum: number;
  buckets: Record<string, number>;
  min: number;
  max: number;
}

export interface MetricsSnapshot {
  ts: number;
  counters: Record<string, { value: number; labels: Record<string, string> }>;
  gauges: Record<string, { value: number; labels: Record<string, string> }>;
  histograms: Record<string, HistogramSnapshot>;
}

export interface MetricsRegistry {
  counter(name: string, labels?: Record<string, string>): Counter;
  gauge(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
  snapshot(): MetricsSnapshot;
  reset(): void;
}

interface HistogramState {
  observe(value: number): void;
  snapshot(): HistogramSnapshot;
}

const HISTOGRAM_SAMPLE_CAP = 1024;

function createHistogramState(): HistogramState {
  const samples: number[] = [];
  let count = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  return {
    observe(v) {
      count += 1;
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
      if (samples.length < HISTOGRAM_SAMPLE_CAP) {
        samples.push(v);
      } else {
        // Reservoir replacement (uniform across the seen window).
        const idx = Math.floor(Math.random() * count);
        if (idx < HISTOGRAM_SAMPLE_CAP) samples[idx] = v;
      }
    },
    snapshot() {
      const sorted = [...samples].sort((a, b) => a - b);
      const quantile = (q: number): number => {
        if (sorted.length === 0) return 0;
        const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * q));
        return sorted[idx] ?? 0;
      };
      return {
        count,
        sum,
        buckets: {
          p50: quantile(0.5),
          p95: quantile(0.95),
          p99: quantile(0.99),
        },
        min: count > 0 ? min : 0,
        max: count > 0 ? max : 0,
      };
    },
  };
}

function metricKey(name: string, labels?: Record<string, string>): string {
  if (labels === undefined) return name;
  const sortedKeys = Object.keys(labels).sort();
  if (sortedKeys.length === 0) return name;
  const labelStr = sortedKeys.map((k) => `${k}=${labels[k]}`).join(",");
  return `${name}{${labelStr}}`;
}

export function createMetricsRegistry(): MetricsRegistry {
  const counters = new Map<string, { value: number; labels: Record<string, string> }>();
  const gauges = new Map<string, { value: number; labels: Record<string, string> }>();
  const histograms = new Map<string, { state: HistogramState; labels: Record<string, string> }>();

  return {
    counter(name, labels) {
      const key = metricKey(name, labels);
      let row = counters.get(key);
      if (row === undefined) {
        row = { value: 0, labels: labels ?? {} };
        counters.set(key, row);
      }
      const target = row;
      return {
        inc(by = 1) {
          target.value += by;
        },
        value() {
          return target.value;
        },
      };
    },
    gauge(name, value, labels) {
      const key = metricKey(name, labels);
      gauges.set(key, { value, labels: labels ?? {} });
    },
    histogram(name, value, labels) {
      const key = metricKey(name, labels);
      let row = histograms.get(key);
      if (row === undefined) {
        row = { state: createHistogramState(), labels: labels ?? {} };
        histograms.set(key, row);
      }
      row.state.observe(value);
    },
    snapshot() {
      return {
        ts: Date.now(),
        counters: Object.fromEntries(counters),
        gauges: Object.fromEntries(gauges),
        histograms: Object.fromEntries(
          [...histograms.entries()].map(([k, h]) => [k, h.state.snapshot()]),
        ),
      };
    },
    reset() {
      counters.clear();
      gauges.clear();
      histograms.clear();
    },
  };
}
