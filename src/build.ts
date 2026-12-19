import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SRC_DIR, "..");
const DEFAULT_OUTFILE = resolve(REPO_ROOT, "dist", "vesper-agent");
const ADMIN_WEB_BUNDLE_PATH = resolve(SRC_DIR, "admin", "web-bundle.ts");
const ADMIN_WEB_ENTRY_PATH = resolve(SRC_DIR, "admin", "web", "main.ts");
const BOT_ENTRY_PATH = resolve(SRC_DIR, "index.ts");

interface BuildCliOptions {
  outfile: string;
}

function parseArgs(argv: readonly string[]): BuildCliOptions {
  let outfile = DEFAULT_OUTFILE;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--outfile" || arg === "-o") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`Missing value after ${arg}.`);
      }
      outfile = resolve(next);
      i += 1;
    } else if (arg.startsWith("--outfile=")) {
      outfile = resolve(arg.slice("--outfile=".length));
    } else if (!arg.startsWith("-")) {
      outfile = resolve(arg);
    } else {
      throw new Error(`Unknown build argument: ${arg}`);
    }
  }

  return { outfile };
}

async function bundleAdminClient(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [ADMIN_WEB_ENTRY_PATH],
    target: "browser",
    minify: true,
  });

  if (!result.success || result.outputs.length === 0) {
    const details = result.logs.map((log) => log.message).join("\n");
    throw new Error(
      `Failed to bundle admin Mini App client:\n${details || "unknown error"}`,
    );
  }

  return await result.outputs[0]!.text();
}

export async function buildAotExecutable(
  outfile = DEFAULT_OUTFILE,
): Promise<{ outfile: string; sizeBytes: number }> {
  const startedAt = performance.now();
  const adminClientJs = await bundleAdminClient();

  mkdirSync(dirname(outfile), { recursive: true });

  const result = await Bun.build({
    entrypoints: [BOT_ENTRY_PATH],
    compile: {
      aot: true,
      outfile,
    },
    plugins: [
      {
        name: "embed-admin-web-bundle",
        setup(build) {
          build.onLoad({ filter: /web-bundle\.ts$/ }, (args) => {
            if (resolve(args.path) !== ADMIN_WEB_BUNDLE_PATH) {
              return undefined;
            }
            return {
              contents: `const CLIENT_JS = ${JSON.stringify(adminClientJs)};\nexport async function loadAdminClientJs() { return CLIENT_JS; }\n`,
              loader: "js",
            };
          });
        },
      },
    ],
  });

  for (const log of result.logs) {
    if (log.level === "error") {
      console.error(log.message);
    } else {
      console.warn(log.message);
    }
  }

  if (!result.success) {
    throw new Error("AOT compilation failed.");
  }

  const { size } = statSync(outfile);
  const elapsedMs = Math.round(performance.now() - startedAt);
  console.log(
    `Built AOT executable: ${outfile} (${(size / (1024 * 1024)).toFixed(1)} MB) in ${elapsedMs}ms`,
  );
  return { outfile, sizeBytes: size };
}

if (import.meta.main) {
  const { outfile } = parseArgs(Bun.argv.slice(2));
  await buildAotExecutable(outfile);
}
