import { defineWorkersProject, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import path from "node:path";

export default [
  { test: { name: "core", include: ["test/*.test.ts"], environment: "node" } },
  defineWorkersProject(async () => {
    const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
    return {
      test: {
        name: "worker",
        include: ["test/worker/**/*.test.ts"],
        setupFiles: ["./test/worker/apply-migrations.ts"],
        poolOptions: {
          workers: {
            singleWorker: true,
            isolatedStorage: false,
            wrangler: { configPath: "./wrangler.toml" },
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: migrations,
                ROUTER_SECRET: "test-secret",
                ALLOW_TEST_CLOCK: "1",
                DEV_TRUST_EMAIL_HEADER: "1",
                ACCESS_AUD: "", // tests use the plain e-mail header
                PIPEDRIVE_TOKEN: "test-token",
                AGENT_COMMISSION_FIELD: "agentcommission0",
                PIPEDRIVE_API_BASE: "https://pipedrive.test/api/v1",
                GREETING_WEBHOOK_URL: "https://hooks.test/greeting",
                OFFER_WEBHOOK_URL: "https://hooks.test/offer",
                ONCALL_WEBHOOK_URL: "https://hooks.test/oncall",
                CLIENT_ACK_WEBHOOK_URL: "https://hooks.test/ack",
              },
            },
          },
        },
      },
    };
  }),
];
