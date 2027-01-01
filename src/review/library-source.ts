// The published source of a library a suspicion names, unpacked for the finding
// check to read. Nothing in it is ever run: no install, no scripts.
//
// The name and version come from a model that read a stranger's pull request, so
// they are untrusted. They only ever fill a slot in a URL of a fixed public
// registry, redirects are refused, every size is capped, and only regular files
// whose path stays inside the folder are written.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

// `github` is for what a project pins by tag or commit and no registry carries:
// an action, a vendored kernel, a tool built at image time.
const ECOSYSTEMS = ["npm", "pypi", "go", "github"] as const;

export interface LibraryRef {
  ecosystem: (typeof ECOSYSTEMS)[number];
  name: string;
  version: string;
}

export const MAX_LIBRARIES = 8;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 20_000;

const NAME: Record<LibraryRef["ecosystem"], RegExp> = {
  npm: /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i,
  pypi: /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i,
  go: /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(\/[a-z0-9_~-][a-z0-9._~-]*)*$/i,
  github: /^[a-z0-9][a-z0-9-]*\/[a-z0-9_-][a-z0-9._-]*$/i,
};
// An exact version: a range (`^2.1.5`) names no single source.
const VERSION = /^v?\d[0-9a-z.+-]*$/i;
// A tag or a commit. A digit is required so that a branch (`main`), which also
// names no single source, is refused.
const GIT_REF = /^(?=.*\d)[0-9a-z][0-9a-z._@+-]*$/i;

export function parseLibraryRef(raw: unknown): LibraryRef | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { ecosystem, name, version } = raw as Record<string, unknown>;
  const known = ECOSYSTEMS.find((e) => e === ecosystem);
  if (
    known === undefined ||
    typeof name !== "string" ||
    name.length > 200 ||
    !NAME[known].test(name) ||
    typeof version !== "string" ||
    version.length > 100 ||
    !(known === "github" ? GIT_REF : VERSION).test(version) ||
    version.includes("..")
  ) {
    return undefined;
  }
  return { ecosystem: known, name, version };
}

export const libraryLabel = (ref: LibraryRef): string =>
  `${ref.ecosystem} ${ref.name}@${ref.version}`;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

// Label -> folder, for the libraries that could be fetched. One that could not
// is left out: the check then answers from the repository, as it does without
// this step. It never throws.
export async function fetchLibraries(
  refs: readonly LibraryRef[],
  dir: string,
  fetchImpl: FetchLike,
): Promise<Map<string, string>> {
  const unique = new Map(refs.map((ref) => [libraryLabel(ref), ref]));
  const wanted = [...unique].slice(0, MAX_LIBRARIES);
  const folders = await Promise.all(
    wanted.map(async ([label, ref], index) => {
      const folder = path.join(dir, String(index + 1));
      try {
        await writeFiles(await download(ref, fetchImpl), folder);
        return [label, folder] as const;
      } catch {
        return undefined;
      }
    }),
  );
  return new Map(folders.filter((entry) => entry !== undefined));
}

async function download(
  ref: LibraryRef,
  fetchImpl: FetchLike,
): Promise<Map<string, Uint8Array>> {
  const get = (url: string) => fetchCapped(url, fetchImpl);
  const { name, version } = ref;
  switch (ref.ecosystem) {
    case "npm":
      return untar(
        await get(
          `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`,
        ),
      );
    case "pypi": {
      // PyPI redirects any other spelling of a name, and redirects are refused.
      const project = name.toLowerCase().replace(/[-_.]+/g, "-");
      const meta = JSON.parse(
        new TextDecoder().decode(
          await get(`https://pypi.org/pypi/${project}/${version}/json`),
        ),
      ) as { urls?: { packagetype?: string; url?: string }[] };
      const url = meta.urls?.find(
        (u) =>
          u.packagetype === "sdist" &&
          u.url?.startsWith("https://files.pythonhosted.org/") &&
          u.url.endsWith(".tar.gz"),
      )?.url;
      if (url === undefined) throw new Error("no source archive");
      return untar(await get(url));
    }
    case "go": {
      // The proxy spells an upper-case letter as `!` and its lower case.
      const escaped = (s: string) =>
        s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
      return unzip(
        await get(
          `https://proxy.golang.org/${escaped(name)}/@v/${escaped(version)}.zip`,
        ),
      );
    }
    case "github":
      return untar(
        await get(
          `https://codeload.github.com/${name}/tar.gz/${encodeURIComponent(version)}`,
        ),
      );
  }
}

async function fetchCapped(
  url: string,
  fetchImpl: FetchLike,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok || response.body === null) {
    throw new Error(`HTTP ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_DOWNLOAD_BYTES) throw new Error("archive too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function untar(archive: Uint8Array): Promise<Map<string, Uint8Array>> {
  const tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  const files = await new Bun.Archive(tar).files();
  const out = new Map<string, Uint8Array>();
  for (const [name, file] of files) out.set(name, await file.bytes());
  return out;
}

const ZIP_END = 0x06054b50;
const ZIP_ENTRY = 0x02014b50;

// Just enough of the format for a module zip from the Go proxy, which stores or
// deflates every entry. Bun reads tar archives only.
export function unzip(archive: Uint8Array): Map<string, Uint8Array> {
  const zip = Buffer.from(archive);
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== ZIP_END) end--;
  if (end < 0) throw new Error("not a zip archive");
  const out = new Map<string, Uint8Array>();
  let left = MAX_UNPACKED_BYTES;
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    if (zip.readUInt32LE(at) !== ZIP_ENTRY) throw new Error("bad zip entry");
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const header = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const start =
      header +
      30 +
      zip.readUInt16LE(header + 26) +
      zip.readUInt16LE(header + 28);
    const data = zip.subarray(start, start + packed);
    if (!name.endsWith("/")) {
      const bytes =
        method === 0 ? data : inflateRawSync(data, { maxOutputLength: left });
      left -= bytes.length;
      if (left <= 0) throw new Error("archive too large");
      out.set(name, bytes);
    }
    at +=
      46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return out;
}

async function writeFiles(
  files: ReadonlyMap<string, Uint8Array>,
  folder: string,
): Promise<void> {
  if (files.size === 0 || files.size > MAX_FILES) {
    throw new Error(`${files.size} files in the archive`);
  }
  for (const [name, bytes] of files) {
    const target = path.resolve(folder, name);
    if (!target.startsWith(folder + path.sep)) {
      throw new Error("archive path leaves its folder");
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { mode: 0o600 });
  }
}
