import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Normalize object key order, but keep array order (including plugins in a group).
// Store digests instead of copies of upstream prompts or user configuration.
export function snapshot(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('缺少预设配置')
  const result = Object.create(null)
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !row.id || Object.hasOwn(result, row.id)) {
      throw new Error('配置项缺少名称或名称重复')
    }
    const text = JSON.stringify(row, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
        : value)
    result[row.id] = createHash('sha256').update(text).digest('hex').slice(0, 24)
  }
  return result
}

export function compare(before, after) {
  const oldIds = Object.keys(before)
  const newIds = Object.keys(after)
  const common = newIds.filter(id => Object.hasOwn(before, id))
  const oldOrder = oldIds.filter(id => Object.hasOwn(after, id))
  return {
    added: newIds.filter(id => !Object.hasOwn(before, id)),
    removed: oldIds.filter(id => !Object.hasOwn(after, id)),
    changed: common.filter(id => before[id] !== after[id]),
    reordered: common.some((id, index) => oldOrder[index] !== id),
  }
}

function describe(diff) {
  const parts = []
  if (diff.added.length) parts.push('新增 ' + diff.added.join('、'))
  if (diff.removed.length) parts.push('移除 ' + diff.removed.join('、'))
  if (diff.changed.length) parts.push('内容变化 ' + diff.changed.join('、'))
  if (diff.reordered) parts.push('配置顺序变化')
  return parts.join('，')
}

// The two command tools have group IDs in Hybrid. Align them by role instead
// of reporting two new and two missing tools on every upgrade.
export function alignShells(hybrid) {
  const result = Object.create(null)
  for (const [key, digest] of Object.entries(hybrid)) {
    const id = key === 'shell-bash' ? 'tool-bash' : key === 'shell-pwsh' ? 'tool-pwsh' : key
    if (Object.hasOwn(result, id)) throw new Error('命令工具有重复配置')
    result[id] = digest
  }
  return result
}

const labels = new Map([
  ['persona', '助手说明'], ['tool-bash', 'Git Bash'], ['tool-pwsh', 'PowerShell'],
  ['tool-fs', '文件编辑'], ['tool-fs-search', '文件搜索'], ['tool-skill', '技能筛选'],
])

export function comparePresets(version, officialRows, hybridRows,
  baseline = JSON.parse(readFileSync(new URL('./doctor-baseline.json', import.meta.url), 'utf8'))) {
  const official = snapshot(officialRows)
  const hybrid = alignShells(snapshot(hybridRows))
  const upgrade = compare(baseline.official, official)
  const local = compare({ ...baseline.official, ...baseline.custom }, hybrid)
  const differences = compare(official, hybrid)
  const same = officialRows.length - differences.removed.length - differences.changed.length
  const changes = describe(upgrade)
  const edits = describe(local)
  const known = differences.changed.map(id => labels.get(id) ?? id)
  const check = version !== baseline.version || !!changes
  return [
    {
      id: 'upgrade', title: '官方预设', status: check ? 'warn' : 'ok', diff: upgrade,
      detail: `与已核对的 ${baseline.version} 相比，${changes || '配置未变化'}。`,
      ...(check && { fix: '版本或配置已变化，旧测试结果可能不再适用。核对差异后重跑离线实测，保留本地定制。' }),
    },
    {
      id: 'presets', title: '混合预设', status: edits ? 'warn' : 'ok', diff: differences,
      detail: `官方 ${officialRows.length} 项，混合 ${hybridRows.length} 项，${same} 项一致。` +
        (known.length ? `内容不同的有${known.join('、')}。` : '') +
        (differences.added.length ? `混合独有 ${differences.added.join('、')}。` : '') +
        (differences.removed.length ? `官方独有 ${differences.removed.join('、')}。` : '') +
        (edits ? `混合预设与上次核对时相比，${edits}。` : ''),
      ...(edits && { fix: '本地行为可能有变。对照项目中的 cordis.patch.yml 和桌面覆盖设置，确认这些调整是否需要保留。' }),
    },
  ]
}
