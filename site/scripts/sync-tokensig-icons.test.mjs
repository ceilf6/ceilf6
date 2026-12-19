import test from "node:test";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

test("sync_tokensig_icons.py Python 单元测试套件全绿", () => {
  execFileSync(
    "python3",
    ["-m", "unittest", "discover", "-s", SCRIPTS_DIR, "-p", "test_sync_tokensig_icons.py"],
    { cwd: SCRIPTS_DIR, stdio: "inherit" },
  );
});
