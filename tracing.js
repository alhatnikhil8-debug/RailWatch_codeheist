require("dotenv").config();
const {
  diag,
  DiagConsoleLogger,
  DiagLogLevel
} = require("@opentelemetry/api");

diag.setLogger(
  new DiagConsoleLogger(),
  DiagLogLevel.DEBUG
);

const { NodeSDK } = require("@opentelemetry/sdk-node");
const { getNodeAutoInstrumentations } = require("@opentelemetry/auto-instrumentations-node");
const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-http");
const { OTLPMetricExporter } = require("@opentelemetry/exporter-metrics-otlp-http");
const { PeriodicExportingMetricReader } = require("@opentelemetry/sdk-metrics");

const endpoint = process.env.GRAFANA_OTLP_ENDPOINT;
const username = process.env.GRAFANA_CLOUD_USER;
const token = process.env.GRAFANA_CLOUD_TOKEN;

if (!endpoint || !username || !token) {
  console.warn("OpenTelemetry OTLP export disabled: configure GRAFANA_OTLP_ENDPOINT, GRAFANA_CLOUD_USER and GRAFANA_CLOUD_TOKEN in .env.");
} else {
  const baseEndpoint = endpoint.replace(/\/+$/, "");
  const authorization = "Basic " + Buffer.from(`${username}:${token}`).toString("base64");
  const headers = { Authorization: authorization };

  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({
      url: `${baseEndpoint}/v1/traces`,
      headers
    }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({
        url: `${baseEndpoint}/v1/metrics`,
        headers
      }),
      exportIntervalMillis: 15000
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-net": { enabled: false },
        "@opentelemetry/instrumentation-runtime-node": { enabled: false },
        "@opentelemetry/instrumentation-pino": { enabled: false }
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
}
