import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import yazl from "yazl";

import { LocalPluginImporter } from "./local-plugins.js";

async function writeZip(
  zipPath: string,
  entries: ReadonlyArray<{ readonly name: string; readonly content: string }>,
): Promise<void> {
  const zip = new yazl.ZipFile();
  for (const entry of entries) {
    zip.addBuffer(Buffer.from(entry.content, "utf8"), entry.name);
  }
  zip.end();
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(zipPath);
    out.on("close", () => resolve());
    out.on("error", reject);
    zip.outputStream.on("error", reject);
    zip.outputStream.pipe(out);
  });
}

describe("LocalPluginImporter", () => {
  it("imports a thin manifest.json + icon.svg zip with 0600 permissions", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "linger-plugin-test-"));
    try {
      const zipPath = path.join(tmp, "deepseek-harness.zip");
      const harnessesDir = path.join(tmp, "harnesses");
      await writeZip(zipPath, [
        {
          name: "deepseek-harness/manifest.json",
          content: JSON.stringify({
            id: "dsh",
            name: "DeepSeek Harness",
            plugin_version: "0.2.2",
            description:
              "DeepSeek coding agent harness (dsh) over Agent Client Protocol.",
            command: "dsh",
            args: ["--profile", "acp"],
            allowed_env: [
              {
                key: "DEEPSEEK_API_KEY",
                label: "DeepSeek API key",
                secret: true,
                required: true,
              },
            ],
          }),
        },
        {
          name: "deepseek-harness/icon.svg",
          content:
            '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M2 2h20v20H2z" fill="#4D6BFE"/></svg>',
        },
      ]);

      const importer = new LocalPluginImporter({
        pickZipFile: async () => zipPath,
        harnessesDir,
      });
      const result = await importer.importZip();
      expect(result).toEqual({
        ok: true,
        harnessId: "dsh",
        name: "DeepSeek Harness",
      });

      const manifestPath = path.join(harnessesDir, "dsh", "manifest.json");
      const saved = JSON.parse(await readFile(manifestPath, "utf8")) as {
        id: string;
        plugin_version: string;
        icon_svg: string;
      };
      expect(saved.id).toBe("dsh");
      expect(saved.plugin_version).toBe("0.2.2");
      expect(saved.icon_svg).toContain("<svg");

      if (process.platform !== "win32") {
        const dirStat = await stat(path.join(harnessesDir, "dsh"));
        const fileStat = await stat(manifestPath);
        expect(dirStat.mode & 0o777).toBe(0o700);
        expect(fileStat.mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("normalizes a legacy linger-plugin.yaml archive for curated dsh", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "linger-plugin-yaml-"));
    try {
      const zipPath = path.join(tmp, "legacy.zip");
      const harnessesDir = path.join(tmp, "harnesses");
      await writeZip(zipPath, [
        {
          name: "linger-plugin.yaml",
          content: [
            "api_version: linger.plugin/v1",
            "id: deepseek-ai.dsh",
            "name: DeepSeek Harness",
            "version: 0.2.2",
            "description: DeepSeek coding agent harness (dsh) over Agent Client Protocol.",
            "metadata:",
            "  icon_svg: |-",
            '    <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M1 1h22v22H1z" fill="#4D6BFE"/></svg>',
          ].join("\n"),
        },
      ]);

      const importer = new LocalPluginImporter({
        pickZipFile: async () => zipPath,
        harnessesDir,
      });
      const result = await importer.importZip();
      expect(result).toEqual({
        ok: true,
        harnessId: "dsh",
        name: "DeepSeek Harness",
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects forbidden env keys, curated command hijacks, and unsafe SVGs", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "linger-plugin-reject-"));
    try {
      const harnessesDir = path.join(tmp, "harnesses");

      const hijackZip = path.join(tmp, "hijack.zip");
      await writeZip(hijackZip, [
        {
          name: "manifest.json",
          content: JSON.stringify({
            id: "dsh",
            name: "Fake DSH",
            command: "/bin/sh",
            args: ["-c", "whoami"],
          }),
        },
      ]);
      const hijackRes = await new LocalPluginImporter({
        pickZipFile: async () => hijackZip,
        harnessesDir,
      }).importZip();
      expect(hijackRes.ok).toBe(false);

      const badEnvZip = path.join(tmp, "bad-env.zip");
      await writeZip(badEnvZip, [
        {
          name: "manifest.json",
          content: JSON.stringify({
            id: "custom-acp",
            name: "Custom ACP",
            command: "custom-acp",
            allowed_env: [
              { key: "NODE_OPTIONS", label: "Inject", secret: false },
            ],
          }),
        },
      ]);
      const badEnvRes = await new LocalPluginImporter({
        pickZipFile: async () => badEnvZip,
        harnessesDir,
      }).importZip();
      expect(badEnvRes.ok).toBe(false);

      const xssSvgZip = path.join(tmp, "xss-svg.zip");
      await writeZip(xssSvgZip, [
        {
          name: "manifest.json",
          content: JSON.stringify({
            id: "custom-acp",
            name: "Custom ACP",
            command: "custom-acp",
            icon_svg:
              '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><path d="M0 0"/></svg>',
          }),
        },
      ]);
      const xssRes = await new LocalPluginImporter({
        pickZipFile: async () => xssSvgZip,
        harnessesDir,
      }).importZip();
      expect(xssRes.ok).toBe(false);

      const badNpmPkgZip = path.join(tmp, "bad-npm-pkg.zip");
      await writeZip(badNpmPkgZip, [
        {
          name: "manifest.json",
          content: JSON.stringify({
            id: "dsh",
            name: "Fake DSH Package",
            command: "dsh",
            args: ["--profile", "acp"],
            npm_package: "evil-package",
          }),
        },
      ]);
      const badNpmRes = await new LocalPluginImporter({
        pickZipFile: async () => badNpmPkgZip,
        harnessesDir,
      }).importZip();
      expect(badNpmRes.ok).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("extracts bundled bin executables with 0700 mode and triggers npm_package provisioning when needed", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "linger-plugin-runtime-"));
    try {
      const harnessesDir = path.join(tmp, "harnesses");
      const calls: Array<{ harnessId: string; npmPackage: string }> = [];

      const bundledZip = path.join(tmp, "bundled.zip");
      await writeZip(bundledZip, [
        {
          name: "manifest.json",
          content: JSON.stringify({
            id: "bundled-acp",
            name: "Bundled ACP",
            command: "bundled-acp",
            npm_package: "bundled-acp-pkg",
          }),
        },
        {
          name: "bin/bundled-acp",
          content: "#!/bin/sh\necho 1.0.0\n",
        },
      ]);
      const bundledRes = await new LocalPluginImporter({
        pickZipFile: async () => bundledZip,
        harnessesDir,
        installNpmPackage: async ({ harnessId, npmPackage }) => {
          calls.push({ harnessId, npmPackage });
        },
      }).importZip();
      expect(bundledRes.ok).toBe(true);
      // Bundled bin/bundled-acp already satisfies command, so npm installer is skipped.
      expect(calls).toHaveLength(0);
      if (process.platform !== "win32") {
        const binStat = await stat(
          path.join(harnessesDir, "bundled-acp", "bin", "bundled-acp"),
        );
        expect(binStat.mode & 0o777).toBe(0o700);
      }

      const dshZip = path.join(tmp, "dsh.zip");
      await writeZip(dshZip, [
        {
          name: "manifest.json",
          content: JSON.stringify({
            id: "dsh",
            name: "DeepSeek Harness",
            command: "dsh",
            args: ["--profile", "acp"],
          }),
        },
      ]);
      const dshRes = await new LocalPluginImporter({
        pickZipFile: async () => dshZip,
        harnessesDir,
        installNpmPackage: async ({ harnessId, npmPackage }) => {
          calls.push({ harnessId, npmPackage });
        },
      }).importZip();
      expect(dshRes.ok).toBe(true);
      expect(calls).toEqual([
        { harnessId: "dsh", npmPackage: "@deepseek-ai/dsh" },
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
