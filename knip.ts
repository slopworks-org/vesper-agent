import type { KnipConfig } from "knip";

const config: KnipConfig = {
  entry: ["src/**/*.test.ts", "e2e/**/*.e2e.test.ts"],
  project: ["src/**/*.ts", "e2e/**/*.ts", "*.ts"],
};

export default config;
