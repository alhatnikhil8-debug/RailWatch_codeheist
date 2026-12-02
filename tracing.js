
require("dotenv").config();

const { NodeSDK } = require("@opentelemetry/sdk-node");
const {
  getNodeAutoInstrumentations
} = require("@opentelemetry/auto-instrumentations-node");

const {
  OTLPTraceExporter
} = require("@opentelemetry/exporter-trace-otlp-http");

const {
  OTLPMetricExporter
} = require("@opentelemetry/exporter-metrics-otlp-http");

const {
  PeriodicExportingMetricReader
} = require("@opentelemetry/sdk-metrics");

const endpoint = process.env.GRAFANA_OTLP_ENDPOINT;
const username = process.env.GRAFANA_CLOUD_USER;
const token = process.env.GRAFANA_CLOUD_TOKEN;

if (!endpoint || !username || !token) {
  throw new Error("Missing Grafana Cloud environment variables");
}

const baseEndpoint = endpoint.replace(/\/+$/, "");

const authorization =
  "Basic " +
  Buffer.from(`${username}:${token}`).toString("base64");

const headers = {
  Authorization: authorization
};

const traceExporter = new OTLPTraceExporter({
  url: `${baseEndpoint}/v1/traces`,
  headers
});

const metricExporter = new OTLPMetricExporter({
  url: `${baseEndpoint}/v1/metrics`,
  headers
});

const sdk = new NodeSDK({
  traceExporter,

  metricReader: new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 15000
  }),

  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-net": {
        enabled: false
      },
      "@opentelemetry/instrumentation-runtime-node": {
        enabled: false
      }
    })
  ]
});

sdk.start();

console.log("RailWatch OpenTelemetry initialized");
console.log("Grafana Cloud OTLP configured");

async function shutdown() {
  try {
    await sdk.shutdown();
    console.log("OpenTelemetry shut down");
  } catch (error) {
    console.error("OpenTelemetry shutdown error:", error);
  }
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
