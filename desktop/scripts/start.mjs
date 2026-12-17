import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import electron from "electron";

const linux = process.platform === "linux";
const child = spawn(electron, ["out/main.cjs", ...process.argv.slice(2)], {
  stdio: ["inherit", "inherit", linux ? "pipe" : "inherit"],
});

if (linux) {
  const knownAtomNotice =
    /^\[\d+(?::\d+)?:\d{4}\/\d{6}\.\d+:ERROR:ui\/gfx\/x\/atom_cache\.cc:\d+\] Add (?:application\/vnd\.portal\.(?:files|filetransfer)|chromium\/x-drag-id) to kAtomsToCache$/;
  const stderr = createInterface({ input: child.stderr });
  stderr.on("line", (line) => {
    if (!knownAtomNotice.test(line)) process.stderr.write(`${line}\n`);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGUSR2"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("close", (code, signal) => {
  if (signal) console.error(electron, "exited with signal", signal);
  process.exitCode = code ?? 1;
});
