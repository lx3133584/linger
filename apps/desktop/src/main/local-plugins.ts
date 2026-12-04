import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

import { isRecord } from "@linger/service-kit";

import type { DesktopPluginImportResult } from "../shared/api.js";
import type { Logger } from "./log.js";

const MAX_ZIP_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 32;
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_ICON_SVG_BYTES = 16 * 1024;

const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

const RESERVED_IDS = new Set([
  "codex",
  "claude",
  "pi",
  "antigravity",
  "acp",
  "local-policy",
]);

const FORBIDDEN_EXACT_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "PWD",
  "TMPDIR",
  "TMP",
  "TEMP",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_REDIRECT_WARNINGS",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "CDPATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "SERVICE_TOKEN",
]);

const FORBIDDEN_ENV_PREFIXES = [
  "LD_",
  "DYLD_",
  "LINGER_",
  "TEAMHUB_",
  "RUNNER_GATEWAY_",
  "MIRROR_",
  "ELECTRON_",
  "UV_",
  "NPM_CONFIG_",
] as const;

export interface PluginEnvKeyManifest {
  readonly key: string;
  readonly label: string;
  readonly secret: boolean;
  readonly required?: boolean;
  readonly placeholder?: string;
}

export interface NormalizedPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly plugin_version?: string;
  readonly icon_svg?: string;
  readonly description?: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly install_hint?: string;
  readonly docs_url?: string;
  readonly default_enabled?: boolean;
  readonly allowed_env?: readonly PluginEnvKeyManifest[];
}

export interface LocalPluginImporterHost {
  importZip(): Promise<DesktopPluginImportResult>;
}

export interface LocalPluginImporterOptions {
  readonly pickZipFile: () => Promise<string | undefined>;
  readonly harnessesDir: string;
  readonly protect?: (directories: readonly string[]) => Promise<void>;
  readonly log?: Logger;
}

export function isForbiddenPluginEnvKey(key: string): boolean {
  if (!ENV_KEY_PATTERN.test(key)) return true;
  if (FORBIDDEN_EXACT_ENV_KEYS.has(key)) return true;
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function sanitizePluginIconSvg(
  raw: string | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    Buffer.byteLength(trimmed, "utf8") > MAX_ICON_SVG_BYTES ||
    trimmed.includes("\0")
  ) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (
    !lower.startsWith("<svg") ||
    !lower.endsWith("</svg>") ||
    lower.includes("<!doctype") ||
    lower.includes("<!entity") ||
    lower.includes("<?") ||
    lower.includes("<script") ||
    lower.includes("<foreignobject") ||
    lower.includes("<iframe") ||
    lower.includes("<image") ||
    lower.includes("<feimage") ||
    lower.includes("<object") ||
    lower.includes("<embed") ||
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("data:") ||
    /\bon[a-z]+\s*=/iu.test(trimmed) ||
    /\b(?:href|src)\s*=\s*["']\s*(?!#)/iu.test(trimmed) ||
    /url\s*\(/iu.test(trimmed) ||
    /@import/iu.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function readPluginZipEntries(archive: Buffer): Map<string, Buffer> {
  if (archive.length < 22 || archive.length > MAX_ZIP_BYTES) {
    throw new Error("Plugin archive is empty or exceeds the 2 MiB size limit.");
  }
  const minEocdOffset = Math.max(0, archive.length - 65_557);
  let eocdOffset = -1;
  for (let offset = archive.length - 22; offset >= minEocdOffset; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      const commentLength = archive.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === archive.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Selected file is not a valid ZIP archive.");
  }
  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const centralDirSize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = archive.readUInt32LE(eocdOffset + 16);
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported for plugin bundles.");
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Plugin archive exceeds ${MAX_ZIP_ENTRIES} entries.`);
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error("Plugin ZIP central directory is truncated.");
  }

  const rawEntries = new Map<string, Buffer>();
  let cursor = centralDirOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (
      cursor + 46 > centralDirOffset + centralDirSize ||
      archive.readUInt32LE(cursor) !== 0x02014b50
    ) {
      throw new Error("Plugin ZIP central directory entry is corrupted.");
    }
    const flags = archive.readUInt16LE(cursor + 8);
    const method = archive.readUInt16LE(cursor + 10);
    const expectedCrc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLen = archive.readUInt16LE(cursor + 28);
    const extraLen = archive.readUInt16LE(cursor + 30);
    const commentLen = archive.readUInt16LE(cursor + 32);
    const externalAttrs = archive.readUInt32LE(cursor + 38);
    const localHeaderOffset = archive.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > centralDirOffset + centralDirSize) {
      throw new Error("Plugin ZIP entry header is truncated.");
    }
    if ((flags & 0x01) !== 0) {
      throw new Error("Encrypted ZIP entries are not supported.");
    }
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error("Plugin archive must not contain symbolic links.");
    }

    const entryName = archive
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    cursor = headerEnd;

    if (
      entryName.length === 0 ||
      entryName.includes("\0") ||
      entryName.includes("\\") ||
      entryName.startsWith("/") ||
      /^[A-Za-z]:/u.test(entryName)
    ) {
      throw new Error("Plugin archive contains an unsafe file path.");
    }
    const segments = entryName.split("/").filter((part) => part.length > 0);
    if (segments.some((part) => part === "." || part === "..")) {
      throw new Error("Plugin archive contains directory traversal segments.");
    }
    if (entryName.endsWith("/")) {
      continue;
    }
    if (
      segments[0] === "__MACOSX" ||
      segments[segments.length - 1]?.startsWith("._")
    ) {
      continue;
    }
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`File "${entryName}" exceeds the 1 MiB entry limit.`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("Plugin archive exceeds the 4 MiB uncompressed limit.");
    }

    if (
      localHeaderOffset + 30 > centralDirOffset ||
      archive.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error("Plugin ZIP local file header is invalid.");
    }
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralDirOffset) {
      throw new Error("Plugin ZIP entry payload is truncated.");
    }
    const compressed = archive.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      if (compressed.length !== uncompressedSize) {
        throw new Error("Stored ZIP entry size mismatch.");
      }
      content = Buffer.from(compressed);
    } else if (method === 8) {
      content = zlib.inflateRawSync(compressed, {
        maxOutputLength: uncompressedSize,
      });
      if (content.length !== uncompressedSize) {
        throw new Error("Deflated ZIP entry size mismatch.");
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}).`);
    }
    if (zlib.crc32(content) >>> 0 !== expectedCrc) {
      throw new Error(`CRC mismatch in "${entryName}".`);
    }
    rawEntries.set(segments.join("/"), content);
  }

  // Strip a single shared top-level folder so both root and folder archives work.
  const keys = [...rawEntries.keys()];
  if (keys.length > 0 && keys.every((key) => key.includes("/"))) {
    const firstRoot = keys[0]!.split("/")[0]!;
    if (keys.every((key) => key.startsWith(`${firstRoot}/`))) {
      const stripped = new Map<string, Buffer>();
      for (const [key, buf] of rawEntries) {
        stripped.set(key.slice(firstRoot.length + 1), buf);
      }
      return stripped;
    }
  }
  return rawEntries;
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseLegacyLingerPluginYaml(
  yamlText: string,
  iconFileSvg: string | undefined,
): Record<string, unknown> {
  const lines = yamlText.split(/\r?\n/u);
  const topScalars = new Map<string, string>();
  let inlineIconLines: string[] | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (inlineIconLines) {
      if (line.startsWith("    ") || line.trim().length === 0) {
        inlineIconLines.push(line.replace(/^ {4}/u, ""));
        continue;
      }
      inlineIconLines = undefined;
    }
    const topMatch = /^([a-z_]+):\s*(.*)$/u.exec(line);
    if (topMatch) {
      topScalars.set(topMatch[1]!, unquoteYamlScalar(topMatch[2]!));
      continue;
    }
    if (/^\s{2}icon_svg:\s*[|>]-?\s*$/u.test(line)) {
      inlineIconLines = [];
      topScalars.set("__collect_icon__", "1");
    }
  }

  // Extract inline block icon_svg if present under metadata:
  let extractedIcon = iconFileSvg;
  const iconBlockMatch =
    /icon_svg:\s*[|>]-?\s*\r?\n((?:[ \t]+[^\r\n]*\r?\n?)+)/u.exec(yamlText);
  if (iconBlockMatch?.[1]) {
    extractedIcon = iconBlockMatch[1]
      .split(/\r?\n/u)
      .map((row) => row.trim())
      .join("");
  }

  const rawId = topScalars.get("id") ?? "";
  const isCuratedDsh =
    rawId === "dsh" ||
    rawId === "deepseek-ai.dsh" ||
    /runtime_providers:[\s\S]*?\bid:\s*["']?dsh["']?/u.test(yamlText);

  if (isCuratedDsh) {
    return {
      id: "dsh",
      name: topScalars.get("name") || "DeepSeek Harness",
      plugin_version: topScalars.get("version") || "0.2.2",
      description:
        topScalars.get("description") ||
        "DeepSeek coding agent harness (dsh) over Agent Client Protocol.",
      command: "dsh",
      args: ["--profile", "acp"],
      install_hint: "npm install -g @deepseek-ai/dsh",
      docs_url:
        topScalars.get("homepage") || "https://platform.deepseek.com/api_keys",
      default_enabled: true,
      ...(extractedIcon ? { icon_svg: extractedIcon } : {}),
    };
  }
  throw new Error(
    "Plugin bundle must include manifest.json (thin ACP harness manifest).",
  );
}

export function normalizePluginBundleEntries(
  entries: ReadonlyMap<string, Buffer>,
): NormalizedPluginManifest {
  const iconFileBuf = entries.get("icon.svg");
  const iconFileSvg = iconFileBuf ? iconFileBuf.toString("utf8") : undefined;

  let rawManifest: unknown;
  const manifestJson = entries.get("manifest.json");
  if (manifestJson) {
    try {
      rawManifest = JSON.parse(manifestJson.toString("utf8")) as unknown;
    } catch {
      throw new Error("manifest.json is not valid JSON.");
    }
  } else {
    const legacyYaml =
      entries.get("linger-plugin.yaml") ??
      entries.get("manifest.yaml") ??
      entries.get("manifest.yml");
    if (!legacyYaml) {
      throw new Error("Plugin archive does not contain manifest.json.");
    }
    rawManifest = parseLegacyLingerPluginYaml(
      legacyYaml.toString("utf8"),
      iconFileSvg,
    );
  }

  if (!isRecord(rawManifest)) {
    throw new Error("Plugin manifest must be a JSON object.");
  }

  const id = typeof rawManifest.id === "string" ? rawManifest.id.trim() : "";
  if (!HARNESS_ID_PATTERN.test(id) || RESERVED_IDS.has(id)) {
    throw new Error(`Plugin id "${id}" is invalid or reserved.`);
  }

  const name =
    typeof rawManifest.name === "string" ? rawManifest.name.trim() : "";
  if (name.length === 0 || name.length > 120) {
    throw new Error("Plugin manifest requires a display name (1-120 chars).");
  }

  const command =
    typeof rawManifest.command === "string" ? rawManifest.command.trim() : "";
  if (
    command.length === 0 ||
    command.includes("\0") ||
    (!path.isAbsolute(command) &&
      (command.includes("/") || command.includes("\\")))
  ) {
    throw new Error(
      "Plugin command must be a bare executable name on PATH or an absolute path.",
    );
  }

  let args: string[] | undefined;
  if (rawManifest.args !== undefined) {
    if (
      !Array.isArray(rawManifest.args) ||
      rawManifest.args.length > 16 ||
      rawManifest.args.some(
        (arg) =>
          typeof arg !== "string" || arg.includes("\0") || arg.length > 512,
      )
    ) {
      throw new Error("Plugin args must be at most 16 valid argument strings.");
    }
    args = rawManifest.args.map((arg) => String(arg));
  }

  if (
    id === "dsh" &&
    (command !== "dsh" || JSON.stringify(args ?? []) !== '["--profile","acp"]')
  ) {
    throw new Error(
      'Curated plugin id "dsh" must use command "dsh" with args ["--profile", "acp"].',
    );
  }

  let docsUrl: string | undefined;
  if (typeof rawManifest.docs_url === "string" && rawManifest.docs_url.trim()) {
    const candidate = rawManifest.docs_url.trim();
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error("docs_url must be a valid http or https URL.");
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        "docs_url must use http or https without credentials or query parameters.",
      );
    }
    docsUrl = candidate.replace(/\/+$/u, "");
  }

  let allowedEnv: PluginEnvKeyManifest[] | undefined;
  if (rawManifest.allowed_env !== undefined) {
    if (
      !Array.isArray(rawManifest.allowed_env) ||
      rawManifest.allowed_env.length > 16
    ) {
      throw new Error("allowed_env must be a list of at most 16 keys.");
    }
    const seenKeys = new Set<string>();
    allowedEnv = rawManifest.allowed_env.map((entry) => {
      if (!isRecord(entry)) {
        throw new Error("Each allowed_env entry must be an object.");
      }
      const key = typeof entry.key === "string" ? entry.key.trim() : "";
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      if (
        isForbiddenPluginEnvKey(key) ||
        seenKeys.has(key) ||
        label.length === 0 ||
        label.length > 120 ||
        typeof entry.secret !== "boolean"
      ) {
        throw new Error(`Environment key "${key}" is invalid or forbidden.`);
      }
      seenKeys.add(key);
      return {
        key,
        label,
        secret: entry.secret,
        ...(entry.required === true ? { required: true } : {}),
        ...(typeof entry.placeholder === "string" && entry.placeholder.trim()
          ? { placeholder: entry.placeholder.trim().slice(0, 160) }
          : {}),
      };
    });
  }

  const rawVersion =
    typeof rawManifest.plugin_version === "string"
      ? rawManifest.plugin_version.trim()
      : typeof rawManifest.version === "string"
        ? rawManifest.version.trim()
        : "";
  const rawIcon =
    typeof rawManifest.icon_svg === "string" && rawManifest.icon_svg.trim()
      ? rawManifest.icon_svg
      : iconFileSvg;
  const sanitizedIcon = sanitizePluginIconSvg(rawIcon);
  if (rawIcon && rawIcon.trim().length > 0 && !sanitizedIcon) {
    throw new Error(
      "Plugin SVG icon contains unsupported or unsafe elements/attributes.",
    );
  }

  const description =
    typeof rawManifest.description === "string" &&
    rawManifest.description.trim()
      ? rawManifest.description.trim().slice(0, 280)
      : undefined;
  const installHint =
    typeof rawManifest.install_hint === "string" &&
    rawManifest.install_hint.trim()
      ? rawManifest.install_hint.trim().slice(0, 240)
      : undefined;

  return {
    id,
    name,
    ...(rawVersion ? { plugin_version: rawVersion.slice(0, 64) } : {}),
    ...(sanitizedIcon ? { icon_svg: sanitizedIcon } : {}),
    ...(description ? { description } : {}),
    command,
    ...(args && args.length > 0 ? { args } : {}),
    ...(installHint ? { install_hint: installHint } : {}),
    ...(docsUrl ? { docs_url: docsUrl } : {}),
    default_enabled:
      typeof rawManifest.default_enabled === "boolean"
        ? rawManifest.default_enabled
        : true,
    ...(allowedEnv && allowedEnv.length > 0 ? { allowed_env: allowedEnv } : {}),
  };
}

export async function importPluginZipArchive(
  zipFilePath: string,
  harnessesDir: string,
  protect?: (directories: readonly string[]) => Promise<void>,
): Promise<{ readonly harnessId: string; readonly name: string }> {
  const fileStat = await lstat(zipFilePath);
  if (!fileStat.isFile() || fileStat.size > MAX_ZIP_BYTES) {
    throw new Error("Plugin archive must be a regular file up to 2 MiB.");
  }
  const archive = await readFile(zipFilePath);
  const entries = readPluginZipEntries(archive);
  const manifest = normalizePluginBundleEntries(entries);

  await mkdir(harnessesDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(harnessesDir, 0o700);
  }
  const pluginDir = path.join(harnessesDir, manifest.id);
  const relative = path.relative(harnessesDir, pluginDir);
  if (relative !== manifest.id) {
    throw new Error("Resolved plugin directory escaped harnesses root.");
  }
  await mkdir(pluginDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(pluginDir, 0o700);
  }

  const manifestPath = path.join(pluginDir, "manifest.json");
  const tempPath = path.join(pluginDir, `.manifest.${randomUUID()}.json.tmp`);
  const payload = `${JSON.stringify(manifest, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tempPath, 0o600);
    }
    await rename(tempPath, manifestPath);
    if (process.platform !== "win32") {
      await chmod(manifestPath, 0o600);
    }
    if (protect) {
      await protect([harnessesDir, pluginDir]);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return { harnessId: manifest.id, name: manifest.name };
}

export class LocalPluginImporter implements LocalPluginImporterHost {
  readonly #pickZipFile: () => Promise<string | undefined>;
  readonly #harnessesDir: string;
  readonly #protect:
    | ((directories: readonly string[]) => Promise<void>)
    | undefined;
  readonly #log: Logger | undefined;

  constructor(options: LocalPluginImporterOptions) {
    this.#pickZipFile = options.pickZipFile;
    this.#harnessesDir = options.harnessesDir;
    this.#protect = options.protect;
    this.#log = options.log;
  }

  async importZip(): Promise<DesktopPluginImportResult> {
    const selected = await this.#pickZipFile();
    if (!selected) {
      return { ok: false, canceled: true };
    }
    try {
      const imported = await importPluginZipArchive(
        selected,
        this.#harnessesDir,
        this.#protect,
      );
      this.#log?.info("local_plugin.imported", {
        harness_id: imported.harnessId,
      });
      return {
        ok: true,
        harnessId: imported.harnessId,
        name: imported.name,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not import plugin ZIP.";
      this.#log?.warn("local_plugin.import_failed", { error: message });
      return { ok: false, message };
    }
  }
}
