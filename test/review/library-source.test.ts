import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  type FetchLike,
  fetchLibraries,
  type LibraryRef,
  MAX_LIBRARIES,
  parseLibraryRef,
} from "#review/library-source";

const dir = () => mkdtemp(path.join(tmpdir(), "crysk-library-"));
const npm = (name: string): LibraryRef => ({
  ecosystem: "npm",
  name,
  version: "1.0.0",
});
const tgz = async (files: Record<string, string>) =>
  Bun.gzipSync(await new Bun.Archive(files).bytes());
const serve =
  (body: Uint8Array | string, urls: string[] = []): FetchLike =>
  async (url, init) => {
    urls.push(url);
    expect(init.redirect).toBe("error");
    return new Response(body as BodyInit);
  };

// One stored and one deflated entry, as the Go proxy writes them.
function zip(files: [string, string, boolean][]): Uint8Array {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text, deflate] of files) {
    const raw = Buffer.from(text);
    const data = deflate ? deflateRawSync(raw) : raw;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(deflate ? 8 : 0, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(head, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

describe("parseLibraryRef", () => {
  test("accepts exact public names", () => {
    for (const [ecosystem, name, version] of [
      ["npm", "@github/copilot-sdk", "1.0.15-preview.3"],
      ["pypi", "pyatmo", "9.4.0"],
      ["go", "gopkg.in/ini.v1", "v1.67.2"],
      ["github", "actions/checkout", "v7"],
      ["github", "a-b/c.d_e", "ed4b7342bc8f0489dd9b649d5288867e35fc6a32"],
    ]) {
      expect(parseLibraryRef({ ecosystem, name, version })).toBeDefined();
    }
  });

  test("refuses anything that could change the URL, and version ranges", () => {
    for (const [ecosystem, name, version] of [
      ["npm", "../../etc", "1.0.0"],
      ["npm", "a/b", "1.0.0"],
      ["npm", "a?x=1", "1.0.0"],
      ["pypi", "a/../b", "1.0.0"],
      ["go", "example.com/../x", "v1.0.0"],
      ["go", "localhost/x", "v1.0.0"],
      ["npm", "a", "^1.0.0"],
      ["github", "a/b", "main"],
      ["github", "a/b", "v1/../../c"],
      ["github", "a/b", "1..2"],
      ["github", "a/b/c", "v1"],
      ["github", "../b", "v1"],
      ["npm", "a", "1.0.0/../../b"],
      ["npm", "a", "latest"],
      ["git", "a", "1.0.0"],
    ]) {
      expect(parseLibraryRef({ ecosystem, name, version })).toBeUndefined();
    }
  });
});

describe("fetchLibraries", () => {
  test("pypi: asks by the canonical name, which is the one it does not redirect", async () => {
    const urls: string[] = [];
    await fetchLibraries(
      [
        { ecosystem: "pypi", name: "PyYAML", version: "6.0.2" },
        { ecosystem: "pypi", name: "typing_extensions", version: "4.1" },
      ],
      await dir(),
      serve("{}", urls),
    );
    expect(urls.sort()).toEqual([
      "https://pypi.org/pypi/pyyaml/6.0.2/json",
      "https://pypi.org/pypi/typing-extensions/4.1/json",
    ]);
  });

  test("github: a tag or commit from codeload, and nothing else", async () => {
    const urls: string[] = [];
    const got = await fetchLibraries(
      [{ ecosystem: "github", name: "actions/checkout", version: "v7" }],
      await dir(),
      serve(await tgz({ "checkout-7/a.js": "x" }), urls),
    );
    expect(urls).toEqual([
      "https://codeload.github.com/actions/checkout/tar.gz/v7",
    ]);
    expect([...got.keys()]).toEqual(["github actions/checkout@v7"]);
  });

  test("npm: unpacks a scoped package", async () => {
    const urls: string[] = [];
    const got = await fetchLibraries(
      [npm("@s/pkg"), npm("@s/pkg")],
      await dir(),
      serve(await tgz({ "package/a.js": "x" }), urls),
    );
    expect(urls).toEqual(["https://registry.npmjs.org/@s/pkg/-/pkg-1.0.0.tgz"]);
    const folder = got.get("npm @s/pkg@1.0.0") ?? "";
    expect(readFileSync(path.join(folder, "package/a.js"), "utf8")).toBe("x");
  });

  test("pypi: takes the source archive, only from PyPI's own host", async () => {
    const archive = await tgz({ "p-1/p.py": "x" });
    const sdist = (url: string): FetchLike => {
      return async (asked) =>
        asked.endsWith("/json")
          ? Response.json({ urls: [{ packagetype: "sdist", url }] })
          : new Response(archive);
    };
    const ref: LibraryRef = { ecosystem: "pypi", name: "p", version: "1" };
    const at = async (url: string) =>
      (await fetchLibraries([ref], await dir(), sdist(url))).size;
    expect(await at("https://files.pythonhosted.org/x/p-1.tar.gz")).toBe(1);
    expect(await at("https://elsewhere.example/p-1.tar.gz")).toBe(0);
  });

  test("go: escapes capitals and reads stored and deflated entries", async () => {
    const urls: string[] = [];
    const got = await fetchLibraries(
      [{ ecosystem: "go", name: "github.com/Foo/bar", version: "v1.0.0" }],
      await dir(),
      serve(
        zip([
          ["m/a.go", "stored", false],
          ["m/b.go", "deflated", true],
        ]),
        urls,
      ),
    );
    expect(urls).toEqual([
      "https://proxy.golang.org/github.com/!foo/bar/@v/v1.0.0.zip",
    ]);
    const folder = [...got.values()][0] ?? "";
    expect(readFileSync(path.join(folder, "m/a.go"), "utf8")).toBe("stored");
    expect(readFileSync(path.join(folder, "m/b.go"), "utf8")).toBe("deflated");
  });

  test("an archive that writes outside its folder is refused", async () => {
    const root = await dir();
    const got = await fetchLibraries(
      [{ ecosystem: "go", name: "example.com/x", version: "v1.0.0" }],
      path.join(root, "libs"),
      serve(zip([["../../escaped", "x", false]])),
    );
    expect(got.size).toBe(0);
    expect(existsSync(path.join(root, "escaped"))).toBe(false);
  });

  test("a failure leaves that library out and never throws", async () => {
    const good = await tgz({ "a.js": "x" });
    const got = await fetchLibraries(
      [npm("bad"), npm("junk"), npm("down"), npm("ok")],
      await dir(),
      async (url) => {
        if (url.includes("/bad/")) return new Response("", { status: 404 });
        if (url.includes("/junk/")) return new Response("not an archive");
        if (url.includes("/down/")) throw new Error("offline");
        return new Response(good);
      },
    );
    expect([...got.keys()]).toEqual(["npm ok@1.0.0"]);
  });

  test("a download past the limit is cut", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const got = await fetchLibraries(
      [npm("big")],
      await dir(),
      async () => new Response(endless),
    );
    expect(got.size).toBe(0);
    expect(sent).toBeLessThan(30);
  });

  test("the number of libraries is capped", async () => {
    const urls: string[] = [];
    await fetchLibraries(
      Array.from({ length: 20 }, (_, i) => npm(`p${i}`)),
      await dir(),
      serve(await tgz({ a: "x" }), urls),
    );
    expect(urls).toHaveLength(MAX_LIBRARIES);
  });
});
