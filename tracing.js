
require("dotenv").config();

const { NodeSDK } = require("@opentelemetry/sdk-node");
const {
  getNodeAutoInstrumentations,
} = require("@opentelemetry/auto-instrumentations-node");
const {
  OTLPTraceExporter,
} = require("@opentelemetry/exporter-trace-otlp-http");
const {
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
} = require("@opentelemetry/api");

// Enable diagnostic logging
diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

if (!endpoint) {
  throw new Error("OTEL_EXPORTER_OTLP_ENDPOINT is missing");
}

const traceEndpoint =
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
  `${endpoint.replace(/\/$/, "")}/v1/traces`;

const rawHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS || "";

const headers = Object.fromEntries(
  rawHeaders.split(",").filter(Boolean).map((item) => {
    const separator = item.indexOf("=");

    if (separator === -1) {
      throw new Error("Invalid OTLP header format");
    }

    return [
      item.slice(0, separator).trim(),
      item.slice(separator + 1).trim(),
    ];
  })
);

const exporter = new OTLPTraceExporter({
  url: traceEndpoint,
  headers,
});

const sdk = new NodeSDK({
  traceExporter: exporter,
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-net": {
        enabled: false,
      },
    }),
  ],
});

sdk.start();

console.log("RailWatch OpenTelemetry initialized");
console.log("Trace endpoint:", traceEndpoint);

async function shutdown() {
  try {
    await sdk.shutdown();
    console.log("OpenTelemetry shut down successfully");
  } catch (error) {
    console.error("OpenTelemetry shutdown failed:", error);
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
