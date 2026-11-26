// bun 的 Glob 替代：匹配用 Node 自带 path.matchesGlob，枚举用 fs/promises 的 glob。
// 保留 bun 的两个方法名（match / scan），调用点不用改。
import { matchesGlob, join } from "node:path";
import { stat, glob as fsGlob } from "node:fs/promises";

export class Glob {
  #pattern: string;

  constructor(pattern: string) {
    this.#pattern = pattern;
  }

  match(path: string): boolean {
    return matchesGlob(path.replaceAll("\\", "/"), this.#pattern);
  }

  // bun 的 scan 产出相对 posix 路径；onlyFiles 过滤掉目录
  async *scan(options: { cwd?: string; onlyFiles?: boolean; followSymlinks?: boolean } = {}): AsyncGenerator<string> {
    const cwd = options.cwd ?? process.cwd();
    for await (const entry of fsGlob(this.#pattern, { cwd })) {
      const rel = String(entry).replaceAll("\\", "/");
      if (options.onlyFiles) {
        try {
          const info = await stat(join(cwd, rel));
          if (!info.isFile()) continue;
        } catch {
          continue;
        }
      }
      yield rel;
    }
  }
}
