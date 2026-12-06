RAILWATCH COMPLETE UPGRADE

Replace the four matching files in your repository root:
server.js
tracing.js
package.json
alloy-config.alloy

Prometheus Codespaces secrets:
GRAFANA_PROMETHEUS_URL
GRAFANA_PROMETHEUS_USERNAME
GRAFANA_PROMETHEUS_PASSWORD

Separate OTLP credentials (retain existing .env values):
GRAFANA_OTLP_ENDPOINT
GRAFANA_CLOUD_USER
GRAFANA_CLOUD_TOKEN

Do not commit .env or share tokens. Keep .env in .gitignore.

After replacing files:
1. npm install
2. Terminal 1: npm start
3. Terminal 2: alloy run --storage.path=/tmp/alloy-data alloy-config.alloy

The demo database is in-memory and resets when the backend restarts.
Prometheus business counters increment as requests are exercised.
