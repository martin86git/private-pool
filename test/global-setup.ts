import { execSync } from "node:child_process";

// Brings the local test database up to date with the migrations (non-destructive).
// Each test then empties the pool tables itself.
export default function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://pp@127.0.0.1:5433/private_pool_test";
  if (!/127\.0\.0\.1|localhost/.test(url)) throw new Error("Tests only run against a local database.");
  execSync("npx prisma migrate deploy", { stdio: "inherit", env: { ...process.env, DATABASE_URL: url } });
}
