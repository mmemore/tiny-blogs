/**
 * 给 `dist/esm/` 打一个 `{"type":"module"}` 标记。
 *
 * 为什么需要它：本包的 `package.json` 保持 `commonjs`（API 侧走 CJS 产物），
 * 而 `.js` 后缀在 Node 里默认按 CJS 解释。在子目录放一份 `package.json` 是
 * 不改后缀、不改根配置就能让同一个目录被当成 ESM 的标准做法。
 *
 * 这份标记文件是构建产物的一部分，不要手工编辑。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const esmDir = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/esm');
mkdirSync(esmDir, { recursive: true });
writeFileSync(resolve(esmDir, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`, 'utf8');
