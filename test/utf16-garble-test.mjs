/**
 * UTF-16 被按字节解码的修复（wsl -l -v 的乱码）。
 *
 * 现场（2026-11-30，观测 1795999307005-477df653）：`wsl -l -v` 的输出被解成
 * ` \x00 \x00N\x00A\x00M\x00E\x00 `，模型读成"WSL 不可用"，差点放弃唯一装了
 * 工具的环境。只对"明显是交错 NUL"的形状动手，普通文本原样返回。
 */
import assert from 'node:assert/strict';
import { deNulUtf16 } from '../lib/wsl-stdin.js';

const real = ' \x00 \x00N\x00A\x00M\x00E\x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00S\x00T\x00A\x00T\x00E\x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00 \x00V\x00E\x00R\x00S\x00I\x00O\x00N\x00';
const fixed = deNulUtf16(real);
assert.ok(fixed.includes('NAME') && fixed.includes('STATE') && fixed.includes('VERSION'), `真实样本应还原为可读文本，实际：${JSON.stringify(fixed)}`);
assert.ok(!fixed.includes('\u0000'), '还原后不得残留 NUL');

// 正常文本不动
assert.equal(deNulUtf16('hello world'), 'hello world');
assert.equal(deNulUtf16('a\u0000b'), 'a\u0000b', '孤立 NUL 不是交错形状，不得猜');
assert.equal(deNulUtf16(''), '');
assert.equal(deNulUtf16(null), '', 'null/undefined 输入返回空串，而不是 "null"');

// NUL 在偶数位（另一种编码形状）→ 不动，避免误修
const evenNul = '\x00a'.repeat(20);
assert.equal(deNulUtf16(evenNul), evenNul, 'NUL 在偶数位时不得按 UTF-16LE 修复');

console.log('utf16-garble OK — 真实样本还原、正常文本不动、形状不符不猜');
