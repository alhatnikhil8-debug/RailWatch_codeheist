
require("./tracing");

const express = require("express");
const cors = require("cors");
const pino = require("pino");
const client = require("prom-client");
const crypto = require("crypto");
const { trace, SpanStatusCode } = require("@opentelemetry/api");

const app = express();
app.use(cors());
app.use(express.json());

const fs = require("fs");
const path = require("path");

const logDirectory = path.join(__dirname, "logs");

if (!fs.existsSync(logDirectory)) {
  fs.mkdirSync(logDirectory, { recursive: true });
}

const logFile = fs.createWriteStream(
  path.join(logDirectory, "railwatch.log"),
  { flags: "a" }
);

const logger = pino(
  { level: process.env.LOG_LEVEL || "info" },
  pino.multistream([
    { stream: process.stdout },
    { stream: logFile }
  ])
);
const tracer = trace.getTracer("railwatch-backend");

const bookings = new Map();
const payments = new Map();
const idempotencyKeys = new Map();

// ===============================
// PROMETHEUS METRICS
// ===============================

const register = new client.Registry();
client.collectDefaultMetrics({
  register,
  prefix: "railwatch_"
});

const bookingCounter = new client.Counter({
  name: "railwatch_bookings_total",
  help: "Total booking operations by outcome",
  labelNames: ["status"],
  registers: [register]
});

const paymentCounter = new client.Counter({
  name: "railwatch_payments_total",
  help: "Total payment operations by outcome",
  labelNames: ["status"],
  registers: [register]
});

const transactionCounter = new client.Counter({
  name: "railwatch_transactions_total",
  help: "Total payment transactions by outcome",
  labelNames: ["status"],
  registers: [register]
});

const failureCounter = new client.Counter({
  name: "railwatch_failures_total",
  help: "Application failures by component and reason",
  labelNames: ["component", "reason"],
  registers: [register]
});

const requestCounter = new client.Counter({
  name: "railwatch_http_requests_total",
  help: "HTTP requests by method, route and status",
  labelNames: ["method", "route", "status"],
  registers: [register]
});

const requestDuration = new client.Histogram({
  name: "railwatch_http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [register]
});

const circuitBreakerState = new client.Gauge({
  name: "railwatch_circuit_breaker_state",
  help: "Circuit breaker state: 0=closed, 1=open, 2=half-open",
  registers: [register]
});

const circuitBreakerFailures = new client.Gauge({
  name: "railwatch_circuit_breaker_failures",
  help: "Current consecutive payment failures",
  registers: [register]
});

const bookingsInMemory = new client.Gauge({
  name: "railwatch_bookings_in_memory",
  help: "Current bookings held in memory",
  registers: [register]
});

const paymentsInMemory = new client.Gauge({
  name: "railwatch_payments_in_memory",
  help: "Current payments held in memory",
  registers: [register]
});

// ===============================
// HTTP METRICS MIDDLEWARE
// ===============================

function metricRoute(req) {
  if (req.route && req.route.path) {
    return `${req.baseUrl || ""}${req.route.path}`;
  }

  if (req.path === "/") return "/";

  return req.path.replace(/\/[0-9a-f-]{12,}/gi, "/:id");
}

app.use((req, res, next) => {
  const start = process.hrtime.bigint();

  res.on("finish", () => {
    const duration =
      Number(process.hrtime.bigint() - start) / 1e9;

    const labels = {
      method: req.method,
      route: metricRoute(req),
      status: String(res.statusCode)
    };

    requestCounter.inc(labels);
    requestDuration.observe(labels, duration);

    const activeSpan = trace.getSpan(
  require("@opentelemetry/api").context.active()
);

const spanContext = activeSpan?.spanContext();

logger.info(
  {
    ...labels,
    duration,
    ...(spanContext
      ? {
          trace_id: spanContext.traceId,
          span_id: spanContext.spanId,
          trace_flags: spanContext.traceFlags.toString(16)
        }
      : {})
  },
  "HTTP request completed"
  );
});

  next();
});

// ===============================
// CIRCUIT BREAKER
// ===============================

let failureCount = 0;
let circuitOpen = false;
let circuitHalfOpen = false;
let circuitOpenedAt = 0;
let halfOpenProbeInProgress = false;

const FAILURE_THRESHOLD = 3;
const RESET_TIMEOUT = 10000;

function updateCircuitMetrics() {
  circuitBreakerState.set(
    circuitOpen ? 1 : circuitHalfOpen ? 2 : 0
  );

  circuitBreakerFailures.set(failureCount);
}

function checkCircuit() {
  // Move OPEN to HALF_OPEN after timeout
  if (
    circuitOpen &&
    Date.now() - circuitOpenedAt >= RESET_TIMEOUT
  ) {
    circuitOpen = false;
    circuitHalfOpen = true;
    halfOpenProbeInProgress = false;

    logger.info("Circuit breaker moved to HALF-OPEN");
    updateCircuitMetrics();
  }

  // Reject requests while OPEN
  if (circuitOpen) {
    throw new Error(
      "Circuit breaker OPEN: Payment unavailable"
    );
  }

  // Allow only one recovery request
  if (circuitHalfOpen) {
    if (halfOpenProbeInProgress) {
      throw new Error(
        "Circuit breaker HALF-OPEN: Recovery test in progress"
      );
    }

    halfOpenProbeInProgress = true;

    logger.info("Circuit breaker recovery test started");
  }
}

function recordFailure() {
  failureCount += 1;
  halfOpenProbeInProgress = false;

  if (failureCount >= FAILURE_THRESHOLD || circuitHalfOpen) {
    circuitOpen = true;
    circuitHalfOpen = false;
    circuitOpenedAt = Date.now();

    logger.error("Circuit breaker OPENED");
  }

  updateCircuitMetrics();
}

function recordSuccess() {
  failureCount = 0;
  circuitOpen = false;
  circuitHalfOpen = false;
  halfOpenProbeInProgress = false;

  logger.info("Circuit breaker CLOSED after successful payment");

  updateCircuitMetrics();
}

// ===============================
// PAYMENT RETRY
// ===============================

async function retryPayment(operation, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === maxRetries) {
        recordFailure();
        throw error;
      }

      const delay = 100 * Math.pow(2, attempt);

      logger.warn(
        {
          attempt: attempt + 1,
          delay,
          error: error.message
        },
        "Payment retry"
      );

      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// ===============================
// FAILURE RECORDING
// ===============================

function recordBookingFailure(reason) {
  bookingCounter.inc({ status: "failed" });
  failureCounter.inc({
    component: "booking",
    reason
  });
}

function recordPaymentFailure(reason) {
  paymentCounter.inc({ status: "failed" });
  transactionCounter.inc({ status: "failed" });

  failureCounter.inc({
    component: "payment",
    reason
  });
}

updateCircuitMetrics();

// ===============================
// HOME & HEALTH
// ===============================

app.get("/", (req, res) => {
  res.send("Welcome to RailWatch Backend!");
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "UP",
    service: "RailWatch Backend",
    circuitBreaker: circuitOpen
      ? "OPEN"
      : circuitHalfOpen
        ? "HALF_OPEN"
        : "CLOSED",
    timestamp: new Date().toISOString()
  });
});

// ===============================
// CREATE BOOKING
// ===============================

app.post("/api/bookings", (req, res) =>
  tracer.startActiveSpan("booking.create", async span => {
    try {
      const {
        passengerName,
        source,
        destination
      } = req.body || {};

      if (!passengerName || !source || !destination) {
        recordBookingFailure("validation");

        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: "Invalid booking input"
        });

        return res.status(400).json({
          success: false,
          message: "Passenger name, source and destination are required"
        });
      }

      const key = req.headers["idempotency-key"];

      if (key && idempotencyKeys.has(`booking:${key}`)) {
        return res.json({
          success: true,
          message: "Existing booking returned",
          booking: idempotencyKeys.get(`booking:${key}`)
        });
      }

      const booking = {
        bookingId: `RW-${crypto.randomUUID()}`,
        passengerName,
        source,
        destination,
        status: "CONFIRMED",
        createdAt: new Date().toISOString()
      };

      bookings.set(booking.bookingId, booking);

      if (key) {
        idempotencyKeys.set(`booking:${key}`, booking);
      }

      bookingCounter.inc({ status: "success" });
      bookingsInMemory.set(bookings.size);

      span.setAttribute("booking.id", booking.bookingId);
      span.setAttribute("booking.source", source);
      span.setAttribute("booking.destination", destination);

      logger.info(
        {
          bookingId: booking.bookingId,
          source,
          destination
        },
        "Booking created"
      );

      return res.status(201).json({
        success: true,
        message: "Ticket booked successfully",
        booking
      });
    } catch (error) {
      recordBookingFailure("internal");

      span.recordException(error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error.message
      });

      logger.error(
        { error: error.message },
        "Booking failed"
      );

      return res.status(500).json({
        success: false,
        message: "Booking failed"
      });
    } finally {
      span.end();
    }
  })
);

// ===============================
// GET BOOKINGS
// ===============================

app.get("/api/bookings", (req, res) => {
  res.json({
    success: true,
    bookings: Array.from(bookings.values())
  });
});

app.get("/api/bookings/:id", (req, res) => {
  const booking = bookings.get(req.params.id);

  if (!booking) {
    failureCounter.inc({
      component: "booking",
      reason: "not_found"
    });

    return res.status(404).json({
      success: false,
      message: "Booking not found"
    });
  }

  return res.json({
    success: true,
    booking
  });
});

// ===============================
// PROCESS PAYMENT
// ===============================

app.post("/api/payments", (req, res) =>
  tracer.startActiveSpan("payment.process", async span => {
    let outcomeRecorded = false;

    try {
      const {
        bookingId,
        simulateFailure = false
      } = req.body || {};

      const key = req.headers["idempotency-key"];

      if (!bookingId) {
        recordPaymentFailure("validation");
        outcomeRecorded = true;

        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: "Booking ID required"
        });

        return res.status(400).json({
          success: false,
          message: "Booking ID is required"
        });
      }

      const booking = bookings.get(bookingId);

      if (!booking) {
        recordPaymentFailure("booking_not_found");
        outcomeRecorded = true;

        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: "Booking not found"
        });

        return res.status(404).json({
          success: false,
          message: "Booking not found"
        });
      }

      if (booking.status === "PAID") {
        return res.json({
          success: true,
          message: "Payment already completed",
          payment: booking.payment
        });
      }

      if (
        key &&
        idempotencyKeys.has(`payment:${key}`)
      ) {
        return res.json({
          success: true,
          message: "Existing payment returned",
          payment: idempotencyKeys.get(`payment:${key}`)
        });
      }

      checkCircuit();

      const payment = await retryPayment(async () => {
        if (simulateFailure) {
          failureCounter.inc({
            component: "payment",
            reason: "simulated_attempt"
          });

          throw new Error("Simulated payment failure");
        }

        return {
          paymentId: `PAY-${crypto.randomUUID()}`,
          bookingId,
          amount: 50,
          status: "SUCCESS",
          timestamp: new Date().toISOString()
        };
      });

      recordSuccess();

      payments.set(payment.paymentId, payment);

      booking.status = "PAID";
      booking.payment = payment;

      if (key) {
        idempotencyKeys.set(`payment:${key}`, payment);
      }

      paymentCounter.inc({ status: "success" });
      transactionCounter.inc({ status: "success" });

      paymentsInMemory.set(payments.size);

      span.setAttribute("booking.id", bookingId);
      span.setAttribute("payment.id", payment.paymentId);
      span.setAttribute("payment.amount", payment.amount);

      logger.info(
        {
          bookingId,
          paymentId: payment.paymentId
        },
        "Payment successful"
      );

      return res.json({
        success: true,
        message: "Payment completed successfully",
        payment
      });
    } catch (error) {
      if (!outcomeRecorded) {
        const reason =
          error.message.includes("Circuit breaker")
            ? "circuit_open"
            : error.message.includes("Simulated")
              ? "simulated_failure"
              : "processing";

        recordPaymentFailure(reason);
      }

      span.recordException(error);

      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error.message
      });

      logger.error(
        { error: error.message },
        "Payment failed"
      );

      const isCircuitError =
        error.message.includes("Circuit breaker");

      return res.status(isCircuitError ? 503 : 500).json({
        success: false,
        message: error.message,
        recovery: "Retry or check circuit breaker status"
      });
    } finally {
      span.end();
    }
  })
);

// ===============================
// GET PAYMENTS
// ===============================

app.get("/api/payments", (req, res) => {
  res.json({
    success: true,
    payments: Array.from(payments.values())
  });
});

// ===============================
// CIRCUIT BREAKER STATUS
// ===============================

app.get("/api/circuit-breaker", (req, res) => {
  res.json({
    state: circuitOpen
      ? "OPEN"
      : circuitHalfOpen
        ? "HALF_OPEN"
        : "CLOSED",
    failureCount,
    threshold: FAILURE_THRESHOLD
  });
});

// ===============================
// PROMETHEUS METRICS
// ===============================

app.get("/metrics", async (req, res) => {
  res.set("Content-Type", register.contentType);
  res.end(await register.metrics());
});

// ===============================
// START SERVER
// ===============================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  logger.info(
    { port: PORT },
    "RailWatch backend started"
  );
});
