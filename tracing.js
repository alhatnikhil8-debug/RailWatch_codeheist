
require("dotenv").config();

const { diag, DiagConsoleLogger, DiagLogLevel } =
  require("@opentelemetry/api");

diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.ERROR);

const { NodeSDK } = require("@opentelemetry/sdk-node");
const {
  getNodeAutoInstrumentations
} = require("@opentelemetry/auto-instrumentations-node");
const {
  OTLPTraceExporter
} = require("@opentelemetry/exporter-trace-otlp-http");

const endpoint = process.env.GRAFANA_OTLP_ENDPOINT;
const username = process.env.GRAFANA_CLOUD_USER;
const token = process.env.GRAFANA_CLOUD_TOKEN;

if (!endpoint || !username || !token) {
  console.warn("Grafana Tempo tracing disabled: missing credentials.");
} else {
  const baseEndpoint = endpoint.replace(/\/+$/, "");

  const authorization =
    "Basic " + Buffer.from(`${username}:${token}`).toString("base64");

  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({
      url: `${baseEndpoint}/v1/traces`,
      headers: {
        Authorization: authorization
      }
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
  console.log("Grafana Tempo trace exporter configured");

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
