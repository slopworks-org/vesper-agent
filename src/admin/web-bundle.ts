import { fileURLToPath } from "node:url";

export async function loadAdminClientJs(): Promise<string> {
  const entryPath = fileURLToPath(new URL("./web/main.ts", import.meta.url));
  const buildResult = await Bun.build({
    entrypoints: [entryPath],
    target: "browser",
    minify: true,
  });

  if (!buildResult.success || buildResult.outputs.length === 0) {
    const details = buildResult.logs.map((log) => log.message).join("; ");
    throw new Error(`Failed to bundle admin Mini App: ${details || "unknown"}`);
  }

  return await buildResult.outputs[0]!.text();
}
