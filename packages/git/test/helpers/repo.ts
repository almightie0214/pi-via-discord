import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { execa } from "execa";

export interface TestRepo {
  readonly repoPath: string;
  readonly cleanup: () => Promise<void>;
}

export async function makeTestRepo(
  opts: {
    initialBranch?: string;
  } = {},
): Promise<TestRepo> {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "pi-via-discord-git-"));
  const branch = opts.initialBranch ?? "main";
  await execa("git", ["init", "--quiet", "--initial-branch", branch], {
    cwd: dir,
  });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execa("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execa("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
  await fsp.writeFile(path.join(dir, "README.md"), "init\n");
  await execa("git", ["add", "."], { cwd: dir });
  await execa("git", ["commit", "-m", "initial"], { cwd: dir });
  return {
    repoPath: dir,
    cleanup: async () => {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function makeBareRemote(sourceRepo: string): Promise<{
  remotePath: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "pi-via-discord-remote-"));
  await execa("git", ["clone", "--bare", sourceRepo, dir]);
  await execa("git", ["remote", "add", "origin", dir], { cwd: sourceRepo });
  await execa("git", ["fetch", "origin"], { cwd: sourceRepo });
  return {
    remotePath: dir,
    cleanup: async () => {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
