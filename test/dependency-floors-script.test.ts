// Black-box coverage of the legs scripts/install-dependency-floors.mjs lists
// for CI's matrix. Each case runs the real script on a fixture package.json,
// with a stand-in `npm` on PATH that answers `npm view` from the fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/install-dependency-floors.mjs", import.meta.url),
);

// The stand-in is a shebang script, and the real npm is npm.cmd on Windows,
// which the script doesn't run.
const skip = process.platform === "win32";

interface Leg {
  name: string;
  install: Record<string, string>;
}

/** The matrix for these ranges. `releases` maps each `name@line` the script
 *  may ask about to what the registry admits for it. */
function legs(dependencies: Record<string, string>, releases: Record<string, string[]>): Leg[] {
  const dir = mkdtempSync(join(tmpdir(), "dependency-floors-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies }));
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin", "npm"),
      [
        `#!${process.execPath}`,
        `const admitted = ${JSON.stringify(releases)}[process.argv[3]];`,
        "if (process.argv[2] !== 'view' || !admitted) process.exit(1);",
        // As npm does, a single match is printed as a string, not a list.
        "console.log(JSON.stringify(admitted.length === 1 ? admitted[0] : admitted));",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` };
    delete env.LEG;
    return JSON.parse(execFileSync(process.execPath, [SCRIPT], { cwd: dir, env, encoding: "utf8", stdio: "pipe" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a leg has every dependency at the highest release its range admits", { skip }, () => {
  assert.deepEqual(
    legs(
      { joined: "^0.9.0 || ^0.10.0", single: "^1.0.0" },
      {
        "joined@^0.9.0": ["0.9.0", "0.9.1"],
        "joined@^0.10.0": ["0.10.4", "0.10.0"],
        "single@^1.0.0": ["1.0.0", "1.2.0"],
      },
    ),
    [
      { name: "lowest", install: { joined: "0.9.0", single: "1.0.0" } },
      { name: "joined 0.10.0", install: { joined: "0.10.0", single: "1.0.0" } },
      { name: "highest", install: { joined: "0.10.4", single: "1.2.0" } },
    ],
  );
});

test("a highest leg where floor legs hold each highest release, but none holds them all", { skip }, () => {
  assert.deepEqual(
    legs(
      { a: "^1.0.0 || ^2.0.0", b: "^3.0.0 || ^4.0.0" },
      { "a@^1.0.0": ["1.0.0"], "a@^2.0.0": ["2.0.0"], "b@^3.0.0": ["3.0.0"], "b@^4.0.0": ["4.0.0"] },
    ),
    [
      { name: "lowest", install: { a: "1.0.0", b: "3.0.0" } },
      { name: "a 2.0.0", install: { a: "2.0.0", b: "3.0.0" } },
      { name: "b 4.0.0", install: { a: "1.0.0", b: "4.0.0" } },
      { name: "highest", install: { a: "2.0.0", b: "4.0.0" } },
    ],
  );
});

test("no highest leg where the lowest one installs the same", { skip }, () => {
  assert.deepEqual(legs({ single: "^1.0.0" }, { "single@^1.0.0": ["1.0.0"] }), [
    { name: "lowest", install: { single: "1.0.0" } },
  ]);
});

test("no highest leg where a line's floor leg installs the same", { skip }, () => {
  assert.deepEqual(
    legs(
      { joined: "^0.9.0 || ^0.10.0", single: "^1.0.0" },
      { "joined@^0.9.0": ["0.9.0"], "joined@^0.10.0": ["0.10.0"], "single@^1.0.0": ["1.0.0"] },
    ),
    [
      { name: "lowest", install: { joined: "0.9.0", single: "1.0.0" } },
      { name: "joined 0.10.0", install: { joined: "0.10.0", single: "1.0.0" } },
    ],
  );
});
