/**
 * 源自 dsh-compaction-vcc（MIT，TsFreddie / Tingfeng）的引擎内核，本包接管维护。
 * 2026-11-27 从 lib/vcc/ 搬入：行为未改，只换了依赖入口（@deepseek-ai/* 统一走 ../host.js）。
 */
// 从 dsh-compaction-vcc 0.7.4 的 src/shadow-check.js 原样搬入（MIT，作者 TsFreddie / Tingfeng）。
// 搬入目的：鲫鱼自己带引擎与编译器，不要求使用者另装 vcc。
// 上游改动不会自动跟过来；DSH 宿主接口变了要手动同步。

/**
 * Duplicate-install self-check.
 *
 * Why this exists (2026-11-07, real incident): the engine can be installed under
 * two different package names on the same machine —
 *
 *   - `dsh-compaction-vcc`                    (bundle install)
 *   - `@deepseek-ai/dsh-compaction-basic`      (alias install)
 *
 * Upgrading overwrites only the name the upgrade targeted. The other directory
 * keeps the version it was first installed with, and because the host resolves
 * `- id: compaction-vcc` by package name, it may load that stale copy. The
 * symptom is the worst kind: the version on disk reads new, every static check
 * passes, and the engine behaves like the old build with no error and no warning.
 *
 * In the incident the profile held `dsh-compaction-vcc@0.7.0` next to
 * `@deepseek-ai/dsh-compaction-basic@0.4.0`; the host loaded 0.4.0 and its
 * output matched a 0.4.0 offline compile exactly.
 *
 * This module finds sibling installs of the same package so the engine can say
 * so once at startup instead of letting the user debug by inference.
 *
 * @module shadow-check
 */

import { readFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Package names this engine may be installed under (current, renamed legacy, transplanted vcc). */
const KNOWN_NAMES = ["dsh-compack-carp", "dsh-fish-jiyu", "dsh-compaction-vcc", "@deepseek-ai/dsh-compaction-basic"];

/**
 * Walk up from `startDir`, yielding every `node_modules` directory found.
 * @param startDir - absolute directory to start from.
 * @param limit - maximum parent hops (guards against pathological trees).
 * @returns absolute `node_modules` paths, nearest first.
 */
function nodeModulesAncestors(startDir, limit = 8) {
  const found = [];
  let dir = resolve(startDir);
  for (let hop = 0; hop < limit; hop += 1) {
    const candidate = join(dir, "node_modules");
    if (existsSync(candidate)) found.push(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

/**
 * 真实路径：符号链接解析到同一实体就用同一个字符串比较。
 * 2026-12-06 修：原来用 path.resolve 做纯词法比较，
 * local-packages + node_modules 符号链接的布局下 `current` 永远 false，
 * 整个自检等于没装（正是"升级了却在跑旧版"这个坑要防的事）。
 */
function realPath(target) {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

/**
 * Read the name/version of a package directory without throwing.
 * @param packageDir - candidate package root.
 * @returns the manifest fields, or undefined when unreadable.
 */
function readManifest(packageDir) {
  try {
    const raw = readFileSync(join(packageDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version !== "string") return undefined;
    return { name: typeof parsed.name === "string" ? parsed.name : "", version: parsed.version };
  } catch {
    return undefined;
  }
}

/**
 * Find every installed copy of this engine reachable from the running module.
 *
 * Deliberately read-only and best-effort: a filesystem surprise must never stop
 * the host from booting. The caller decides whether to warn.
 *
 * @param moduleUrl - `import.meta.url` of the running copy.
 * @returns every copy found, including the running one (`current: true`).
 */
export function findInstalledCopies(moduleUrl) {
  let selfDir;
  try {
    // 2026-11-27 修：文件在 <pkg>/lib/engine/ 里，退两层只到 <pkg>/lib，
    // `current` 于是永远是 false，整个自检等于没装。
    // 2026-12-06 修（Windows）：URL.pathname 在 Windows 上返回 `/C:/...`（盘符前多一个斜杠），
    // 后续 readManifest / realpathSync / node_modules 祖先扫描全部基于非法路径，自检恒失效。
    // 改用 fileURLToPath 还原真实文件系统路径。
    selfDir = dirname(dirname(dirname(fileURLToPath(moduleUrl))));
  } catch {
    return [];
  }
  // 2026-12-06 修：运行中的那份自己也要算进来。
  // 原来只扫 node_modules，local-packages 布局下"当前副本"根本不在列表里，
  // describeShadowInstalls 找不到 current 就永远不报警——自检等于没装。
  const copies = [];
  const selfReal = realPath(selfDir);
  const selfManifest = readManifest(selfDir);
  copies.push({ dir: selfDir, version: selfManifest?.version ?? "", current: true });
  const seen = new Set([selfReal]);
  for (const modulesDir of nodeModulesAncestors(dirname(selfDir))) {
    for (const name of KNOWN_NAMES) {
      const dir = join(modulesDir, name);
      if (!existsSync(dir)) continue;
      const dirReal = realPath(dir);
      if (seen.has(dirReal)) continue;
      seen.add(dirReal);
      const manifest = readManifest(dir);
      if (manifest === undefined) continue;
      // Only count directories that really hold this engine; a profile may
      // legitimately have the official basic package under the same name.
      const isThisEngine = manifest.name === "dsh-compack-carp" || manifest.name === "dsh-fish-jiyu" || manifest.name === "dsh-compaction-vcc";
      if (!isThisEngine) continue;
      copies.push({ dir, version: manifest.version, current: false });
    }
  }
  return copies;
}

/**
 * Build the warning line for stale sibling installs.
 *
 * Returns undefined when there is nothing worth saying: a single copy, or
 * multiple copies that all report the same version (harmless duplication).
 *
 * @param moduleUrl - `import.meta.url` of the running copy.
 * @returns a one-line warning, or undefined.
 */
export function describeShadowInstalls(moduleUrl) {
  const copies = findInstalledCopies(moduleUrl);
  const current = copies.find((copy) => copy.current);
  if (current === undefined) return undefined;
  const stale = copies.filter((copy) => !copy.current && copy.version !== current.version);
  if (stale.length === 0) return undefined;
  const detail = copies
    .map((copy) => `${copy.current ? "[running] " : "[shadow]  "}${copy.dir.replace(/\/node_modules\//, "/node_modules/")}=${copy.version}`)
    .join("; ");
  return (
    `another copy of this engine is installed at a different version (${detail}). ` +
    `The host may load the shadow copy, so an upgrade can look applied while the old build runs. ` +
    `Remove the extra directory AND its dependency entry from the profile package.json, then restart.`
  );
}
