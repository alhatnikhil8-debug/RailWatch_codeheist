
require("./tracing");

const express = require("express");
const cors = require("cors");
const pino = require("pino");
const client = require("prom-client");
const crypto = require("crypto");
const { trace } = require("@opentelemetry/api");

const app = express();

app.use(cors());
app.use(express.json());

const logger = pino({
    level: "info"
});

const tracer = trace.getTracer("railwatch-backend");

// In-memory database for hackathon demo
const bookings = new Map();
const payments = new Map();
const idempotencyKeys = new Map();

// Prometheus metrics
const register = new client.Registry();


const bookingCounter = new client.Counter({
    name: "railwatch_bookings_total",
    help: "Total booking requests",
    registers: [register]
});

const paymentCounter = new client.Counter({
    name: "railwatch_payments_total",
    help: "Total payment attempts",
    labelNames: ["status"],
    registers: [register]
});

const failureCounter = new client.Counter({
    name: "railwatch_failures_total",
    help: "Total simulated failures",
    registers: [register]
});

const requestDuration = new client.Histogram({
    name: "railwatch_http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status"],
    registers: [register]
});

// HTTP monitoring middleware
app.use((req, res, next) => {
    const start = process.hrtime();

    res.on("finish", () => {
        const elapsed = process.hrtime(start);
        const duration = elapsed[0] + elapsed[1] / 1e9;

        requestDuration.observe(
            {
                method: req.method,
                route: req.route?.path || req.path,
                status: String(res.statusCode)
            },
            duration
        );

        logger.info({
            method: req.method,
            path: req.path,
            status: res.statusCode,
            duration
        }, "HTTP request completed");
    });

    next();
});

// Circuit breaker
let failureCount = 0;
let circuitOpen = false;
let circuitOpenedAt = 0;

const FAILURE_THRESHOLD = 3;
const RESET_TIMEOUT = 10000;

function checkCircuit() {
    if (
        circuitOpen &&
        Date.now() - circuitOpenedAt >= RESET_TIMEOUT
    ) {
        circuitOpen = false;
        failureCount = 0;

        logger.info("Circuit breaker moved to HALF-OPEN");
        return;
    }

    if (circuitOpen) {
        throw new Error("Circuit breaker OPEN: Payment unavailable");
    }
}

function recordFailure() {
    failureCount++;

    if (failureCount >= FAILURE_THRESHOLD) {
        circuitOpen = true;
        circuitOpenedAt = Date.now();

        logger.error("Circuit breaker OPENED");
    }
}

function recordSuccess() {
    failureCount = 0;
    circuitOpen = false;
}

// Retry mechanism with exponential backoff
async function retryPayment(operation, maxRetries = 2) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await operation();
        } catch (error) {
            if (attempt === maxRetries) {
                recordFailure();
                throw error;
            }

            const delay = 100 * Math.pow(2, attempt);

            logger.warn({
                attempt: attempt + 1,
                delay,
                error: error.message
            }, "Payment retry");

            await new Promise(resolve =>
                setTimeout(resolve, delay)
            );
        }
    }
}

// Home API
app.get("/", (req, res) => {
    res.send("Welcome to RailWatch Backend!");
});

// Health check API
app.get("/api/health", (req, res) => {
    res.json({
        status: "UP",
        service: "RailWatch Backend",
        circuitBreaker: circuitOpen ? "OPEN" : "CLOSED",
        timestamp: new Date().toISOString()
    });
});

// Create ticket booking
app.post("/api/bookings", async (req, res) => {
    const span = tracer.startSpan("booking.create");

    try {
        const { passengerName, source, destination } = req.body;

        if (!passengerName || !source || !destination) {
            return res.status(400).json({
                success: false,
                message: "Passenger name, source and destination are required"
            });
        }

        const key = req.headers["idempotency-key"];

        if (key && idempotencyKeys.has("booking:" + key)) {
            return res.json({
                success: true,
                message: "Existing booking returned",
                booking: idempotencyKeys.get("booking:" + key)
            });
        }

        const booking = {
            bookingId: "RW-" + crypto.randomUUID(),
            passengerName,
            source,
            destination,
            status: "CONFIRMED",
            createdAt: new Date().toISOString()
        };

        bookings.set(booking.bookingId, booking);

        if (key) {
            idempotencyKeys.set("booking:" + key, booking);
        }

        bookingCounter.inc();

        span.setAttribute("booking.id", booking.bookingId);

        logger.info({
            bookingId: booking.bookingId,
            source,
            destination
        }, "Booking created");

        res.status(201).json({
            success: true,
            message: "Ticket booked successfully",
            booking
        });

    } catch (error) {
        logger.error(error, "Booking failed");

        res.status(500).json({
            success: false,
            message: error.message
        });
    } finally {
        span.end();
    }
});

// Get all bookings
app.get("/api/bookings", (req, res) => {
    res.json({
        success: true,
        bookings: Array.from(bookings.values())
    });
});

// Get booking by ID
app.get("/api/bookings/:id", (req, res) => {
    const booking = bookings.get(req.params.id);

    if (!booking) {
        return res.status(404).json({
            success: false,
            message: "Booking not found"
        });
    }

    res.json({
        success: true,
        booking
    });
});

// Payment API
app.post("/api/payments", async (req, res) => {
    const span = tracer.startSpan("payment.process");

    try {
        const { bookingId, simulateFailure = false } = req.body;

        const key = req.headers["idempotency-key"];

        if (!bookingId) {
            return res.status(400).json({
                success: false,
                message: "Booking ID is required"
            });
        }

        const booking = bookings.get(bookingId);

        if (!booking) {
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

        if (key && idempotencyKeys.has("payment:" + key)) {
            return res.json({
                success: true,
                message: "Existing payment returned",
                payment: idempotencyKeys.get("payment:" + key)
            });
        }

        checkCircuit();

        const payment = await retryPayment(async () => {

            // Failure simulation for hackathon demo
            if (simulateFailure) {
                failureCounter.inc();
                throw new Error("Simulated payment failure");
            }

            return {
                paymentId: "PAY-" + crypto.randomUUID(),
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
            idempotencyKeys.set("payment:" + key, payment);
        }

        paymentCounter.inc({ status: "success" });

        span.setAttribute("booking.id", bookingId);
        span.setAttribute("payment.id", payment.paymentId);

        logger.info({
            bookingId,
            paymentId: payment.paymentId
        }, "Payment successful");

        res.json({
            success: true,
            message: "Payment completed successfully",
            payment
        });

    } catch (error) {
        paymentCounter.inc({ status: "failed" });

        logger.error({
            error: error.message
        }, "Payment failed");

        const isCircuitError = error.message.includes("Circuit breaker");

        res.status(isCircuitError ? 503 : 500).json({
            success: false,
            message: error.message,
            recovery: "Retry or check circuit breaker status"
        });

    } finally {
        span.end();
    }
});

// Get all payments
app.get("/api/payments", (req, res) => {
    res.json({
        success: true,
        payments: Array.from(payments.values())
    });
});

// Circuit breaker status
app.get("/api/circuit-breaker", (req, res) => {
    res.json({
        state: circuitOpen ? "OPEN" : "CLOSED",
        failureCount,
        threshold: FAILURE_THRESHOLD
    });
});

// Prometheus metrics endpoint
app.get("/metrics", async (req, res) => {
    res.set("Content-Type", register.contentType);
    res.end(await register.metrics());
});

// Start server
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    logger.info({
        port: PORT
    }, "RailWatch backend started");

});
