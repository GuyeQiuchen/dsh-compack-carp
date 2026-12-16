/**
 * 报告说真话：after 以实际写进检查点为准；重复安装自检能认出自己。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeReport } from '../lib/report.js'
import { findInstalledCopies, describeShadowInstalls } from '../lib/engine/shadow-check.js'

test('after 取调用方给的值，不被 stats.tokens 覆盖', () => {
  const r = makeReport({ after: 400, stats: { tokens: 300, tierTokens: { raw: 300 } } })
  assert.equal(r.after, 400)
  assert.equal(r.summary.constraintTokens, 0)
  assert.equal(r.summary.alertTokens, 0)
})

test('约束区与提醒的 token 单独记账', () => {
  const r = makeReport({ after: 400, stats: { tokens: 300, tierTokens: { raw: 300 } }, constraintTokens: 80, alertTokens: 20 })
  const sum = Object.values(r.summary.tierTokens).reduce((a, b) => a + b, 0)
  assert.equal(sum + r.summary.constraintTokens + r.summary.alertTokens, r.after)
})

test('重复安装自检能认出「当前这份」', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jiyu-shadow-'))
  try {
    const pkg = path.join(root, 'node_modules', 'dsh-compack-carp')
    fs.mkdirSync(path.join(pkg, 'lib', 'engine'), { recursive: true })
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-compack-carp', version: '9.9.9' }))
    const url = `file://${pkg}/lib/engine/shadow-check.js`
    const copies = findInstalledCopies(url)
    assert.equal(copies.length, 1)
    assert.equal(copies[0].current, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('重复安装自检：运行副本在 local-packages、node_modules 是符号链接时，认得出自己在跑', (t) => {
  // 2026-12-06：这套是本机真实布局（local-packages 放代码，node_modules 是指过去的符号链接）。
  // 旧实现只扫 node_modules，运行副本不在列表里 → current 永远 false，自检等于没装。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jiyu-symlink-'))
  try {
    const real = path.join(root, 'local-packages', 'dsh-compack-carp')
    fs.mkdirSync(path.join(real, 'lib', 'engine'), { recursive: true })
    fs.writeFileSync(path.join(real, 'package.json'), JSON.stringify({ name: 'dsh-compack-carp', version: '1.4.2' }))
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    try {
      fs.symlinkSync(real, path.join(root, 'node_modules', 'dsh-compack-carp'))
    } catch (err) {
      // Windows 未开开发者模式/非管理员时建符号链接会 EPERM——属环境限制，跳过而非失败。
      if (err.code === 'EPERM' || err.code === 'EACCES') { t.skip('无创建符号链接权限（Windows 需开发者模式）'); return }
      throw err
    }
    const url = `file://${real}/lib/engine/shadow-check.js`
    const copies = findInstalledCopies(url)
    assert.equal(copies.length, 1, '符号链接不该算成第二份：' + JSON.stringify(copies))
    assert.equal(copies[0].current, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('重复安装自检：node_modules 里真有旧版本副本时要报警', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jiyu-shadow2-'))
  try {
    const real = path.join(root, 'local-packages', 'dsh-compack-carp')
    fs.mkdirSync(path.join(real, 'lib', 'engine'), { recursive: true })
    fs.writeFileSync(path.join(real, 'package.json'), JSON.stringify({ name: 'dsh-compack-carp', version: '1.4.2' }))
    const old = path.join(root, 'node_modules', 'dsh-compack-carp')
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(path.join(old, 'package.json'), JSON.stringify({ name: 'dsh-compack-carp', version: '1.4.0' }))
    const url = `file://${real}/lib/engine/shadow-check.js`
    const copies = findInstalledCopies(url)
    assert.equal(copies.length, 2)
    assert.equal(copies.filter((c) => c.current).length, 1)
    assert.match(describeShadowInstalls(url), /different version/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
